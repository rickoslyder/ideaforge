import type { Project, Message } from "@/lib/db/types";
import type { LocalProject, LocalMessage } from "@/lib/local-db/schema";
import { createLocalIdMap, mergeMessages, mergeProjects } from "./merge";

export interface LocalPullPayload {
  projects: Record<string, Project>;
  messages: Record<string, Message>;
}

export interface LocalSyncTables {
  projects: {
    toArray: () => Promise<LocalProject[]>;
    bulkPut: (items: LocalProject[]) => Promise<unknown>;
  };
  messages: {
    toArray: () => Promise<LocalMessage[]>;
    bulkPut: (items: LocalMessage[]) => Promise<unknown>;
  };
}

function toIsoString(value: Date | string | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim()) return value;
  return new Date(0).toISOString();
}

function toDate(value: string | null | undefined, fallback: Date = new Date()): Date {
  if (!value) return fallback;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed) : fallback;
}

export function toSyncProject(local: LocalProject): Project {
  return {
    id: local.remoteId ?? local.localId,
    clerk_user_id: local.clerkUserId,
    name: local.name,
    initial_idea: local.initialIdea ?? null,
    current_phase: local.currentPhase,
    request_content: local.requestContent ?? null,
    spec_content: local.specContent ?? null,
    spec_config: local.specConfig ?? null,
    plan_content: local.planContent ?? null,
    created_at: toIsoString(local.createdAt),
    updated_at: toIsoString(local.updatedAt),
    deleted_at: local.deletedAt ? toIsoString(local.deletedAt) : null,
    local_id: local.localId,
    sync_status: local.syncStatus,
    last_synced_at: local.lastSyncedAt ? toIsoString(local.lastSyncedAt) : null,
  };
}

export function toSyncMessage(
  local: LocalMessage,
  projectLocalToRemoteId: ReadonlyMap<string, string>
): Message {
  return {
    id: local.remoteId ?? local.localId,
    project_id: projectLocalToRemoteId.get(local.projectLocalId) ?? local.projectLocalId,
    phase: local.phase,
    role: local.role,
    content: local.content,
    model: local.model ?? null,
    provider: local.provider ?? null,
    input_tokens: local.inputTokens ?? null,
    output_tokens: local.outputTokens ?? null,
    cost: local.cost ?? null,
    created_at: toIsoString(local.createdAt),
    local_id: local.localId,
    sync_status: local.syncStatus,
  };
}

export function fromSyncProject(
  remote: Project,
  existing?: LocalProject
): LocalProject {
  const localId = remote.local_id || existing?.localId || remote.id;
  return {
    localId,
    remoteId: remote.id || existing?.remoteId,
    clerkUserId: remote.clerk_user_id,
    name: remote.name,
    initialIdea: remote.initial_idea ?? undefined,
    currentPhase: remote.current_phase,
    requestContent: remote.request_content ?? undefined,
    specContent: remote.spec_content ?? undefined,
    specConfig: remote.spec_config ?? undefined,
    planContent: remote.plan_content ?? undefined,
    createdAt: toDate(remote.created_at, existing?.createdAt),
    updatedAt: toDate(remote.updated_at, existing?.updatedAt),
    deletedAt: remote.deleted_at ? toDate(remote.deleted_at) : undefined,
    syncStatus: remote.sync_status === "pending" ? "pending" : "synced",
    lastSyncedAt: remote.last_synced_at
      ? toDate(remote.last_synced_at)
      : new Date(),
  };
}

export function fromSyncMessage(
  remote: Message,
  projectRemoteToLocalId: ReadonlyMap<string, string>,
  existing?: LocalMessage
): LocalMessage {
  const localId = remote.local_id || existing?.localId || remote.id;
  const projectLocalId =
    existing?.projectLocalId ||
    projectRemoteToLocalId.get(remote.project_id) ||
    remote.project_id;
  return {
    localId,
    remoteId: remote.id || existing?.remoteId,
    projectLocalId,
    phase: remote.phase,
    role: remote.role,
    content: remote.content,
    model: remote.model ?? undefined,
    provider: remote.provider ?? undefined,
    inputTokens: remote.input_tokens ?? undefined,
    outputTokens: remote.output_tokens ?? undefined,
    cost: remote.cost ?? undefined,
    createdAt: toDate(remote.created_at, existing?.createdAt),
    syncStatus: remote.sync_status === "pending" ? "pending" : "synced",
  };
}

export function buildLocalPullPayload(
  localProjects: LocalProject[],
  localMessages: LocalMessage[]
): LocalPullPayload {
  const projectLocalToRemote = new Map<string, string>();
  for (const p of localProjects) {
    if (p.remoteId) {
      projectLocalToRemote.set(p.localId, p.remoteId);
    }
  }

  const syncProjects = localProjects.map(toSyncProject);
  const syncMessages = localMessages.map((m) =>
    toSyncMessage(m, projectLocalToRemote)
  );

  return {
    projects: createLocalIdMap(syncProjects),
    messages: createLocalIdMap(syncMessages),
  };
}

export async function applyPulledEntitiesToLocalDb(
  db: LocalSyncTables,
  localProjects: LocalProject[],
  localMessages: LocalMessage[],
  pulledProjects: Project[],
  pulledMessages: Message[]
): Promise<{ projectsApplied: number; messagesApplied: number }> {
  const projectLocalToRemote = new Map<string, string>();
  const existingProjectsByKey = new Map<string, LocalProject>();
  for (const p of localProjects) {
    existingProjectsByKey.set(p.localId, p);
    if (p.remoteId) {
      projectLocalToRemote.set(p.localId, p.remoteId);
      existingProjectsByKey.set(p.remoteId, p);
    }
  }

  const existingMessagesByKey = new Map<string, LocalMessage>();
  for (const m of localMessages) {
    existingMessagesByKey.set(m.localId, m);
    if (m.remoteId) {
      existingMessagesByKey.set(m.remoteId, m);
    }
  }

  const mergedProjects =
    pulledProjects.length > 0
      ? mergeProjects(localProjects.map(toSyncProject), pulledProjects)
      : localProjects.map(toSyncProject);

  const projectRemoteToLocal = new Map<string, string>();
  for (const p of localProjects) {
    if (p.remoteId) projectRemoteToLocal.set(p.remoteId, p.localId);
    projectRemoteToLocal.set(p.localId, p.localId);
  }

  const nextLocalProjects: LocalProject[] = [];
  if (pulledProjects.length > 0) {
    for (const p of mergedProjects) {
      const existing =
        (p.local_id ? existingProjectsByKey.get(p.local_id) : undefined) ??
        existingProjectsByKey.get(p.id);
      const localProj = fromSyncProject(p, existing);
      nextLocalProjects.push(localProj);
      if (localProj.remoteId) {
        projectRemoteToLocal.set(localProj.remoteId, localProj.localId);
      }
      projectRemoteToLocal.set(localProj.localId, localProj.localId);
    }
    await db.projects.bulkPut(nextLocalProjects);
  }

  const nextLocalMessages: LocalMessage[] = [];
  if (pulledMessages.length > 0) {
    const mergedMessages = mergeMessages(
      localMessages.map((m) => toSyncMessage(m, projectLocalToRemote)),
      pulledMessages
    );
    for (const m of mergedMessages) {
      const existing =
        (m.local_id ? existingMessagesByKey.get(m.local_id) : undefined) ??
        existingMessagesByKey.get(m.id);
      nextLocalMessages.push(fromSyncMessage(m, projectRemoteToLocal, existing));
    }
    await db.messages.bulkPut(nextLocalMessages);
  }

  return {
    projectsApplied: nextLocalProjects.length,
    messagesApplied: nextLocalMessages.length,
  };
}
