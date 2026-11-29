import { supabase } from "@/lib/db/client";
import type { Project, Message } from "@/lib/db/types";
import type { SyncConflict } from "@/stores/sync-store";
import {
  advanceSyncWatermark,
  autoResolve,
  createConflict,
  detectConflict,
  type EntityWithTimestamp,
} from "./conflict-resolver";

export interface PullResult {
  projects: Project[];
  messages: Message[];
  conflicts: SyncConflict[];
  lastSyncedAt: string;
}

export interface LocalData {
  projects: Record<string, Project>;
  messages: Record<string, Message>;
}

function getSafeRecordValue<T>(
  record: Record<string, T> | null | undefined,
  key: string | null | undefined
): T | null {
  if (!record || !key) return null;
  if (!Object.hasOwn(record, key)) return null;
  return record[key] ?? null;
}

// Pull changes from Supabase since last sync (strictly tenant-scoped on server)
export async function pullChanges(
  userId: string,
  lastSyncedAt: string | null,
  localData: LocalData
): Promise<PullResult> {
  const conflicts: SyncConflict[] = [];
  const candidateTimestamps: Array<string | null | undefined> = [];

  // Always derive authoritative owned project IDs server-side (never trust client project IDs!)
  const { data: ownedProjectRows, error: ownedError } = await supabase
    .from("projects")
    .select("id")
    .eq("clerk_user_id", userId);

  if (ownedError) throw ownedError;
  const ownedProjectIds = (ownedProjectRows || []).map((p: { id: string }) => p.id);

  // Build query for changed projects scoped to userId
  let projectsQuery = supabase
    .from("projects")
    .select("*")
    .eq("clerk_user_id", userId);

  if (lastSyncedAt) {
    projectsQuery = projectsQuery.gt("updated_at", lastSyncedAt);
  }

  const { data: remoteProjects, error: projectsError } = await projectsQuery;
  if (projectsError) throw projectsError;

  const resolvedProjects: Project[] = [];
  for (const remote of (remoteProjects || []) as Project[]) {
    candidateTimestamps.push(remote.updated_at);
    const localProject = getSafeRecordValue(localData.projects, remote.local_id);

    if (
      localProject &&
      detectConflict(
        localProject as unknown as EntityWithTimestamp,
        remote as unknown as EntityWithTimestamp,
        lastSyncedAt
      )
    ) {
      const conflict = createConflict(
        "project",
        remote.id,
        localProject as unknown as EntityWithTimestamp,
        remote as unknown as EntityWithTimestamp
      );
      conflicts.push(conflict);

      // Protect unpushed local pending edits during pull until explicitly resolved
      const strategy =
        localProject.sync_status === "pending" ? "local_wins" : "latest_wins";
      const { data } = autoResolve(
        localProject as unknown as EntityWithTimestamp,
        remote as unknown as EntityWithTimestamp,
        strategy
      );
      resolvedProjects.push(data as unknown as Project);
    } else {
      resolvedProjects.push(remote);
    }
  }

  // Strictly scope messages to server-verified ownedProjectIds (empty -> zero rows, never unscoped!)
  let remoteMessages: Message[] = [];
  if (ownedProjectIds.length > 0) {
    let messagesQuery = supabase
      .from("messages")
      .select("*")
      .in("project_id", ownedProjectIds);

    if (lastSyncedAt) {
      messagesQuery = messagesQuery.gt("created_at", lastSyncedAt);
    }

    const { data, error: messagesError } = await messagesQuery;
    if (messagesError) throw messagesError;
    remoteMessages = (data || []) as Message[];
  }

  const resolvedMessages: Message[] = [];
  for (const remote of remoteMessages) {
    candidateTimestamps.push(remote.created_at);
    const localMessage = getSafeRecordValue(localData.messages, remote.local_id);

    if (
      localMessage &&
      detectConflict(
        localMessage as unknown as EntityWithTimestamp,
        remote as unknown as EntityWithTimestamp,
        lastSyncedAt
      )
    ) {
      const conflict = createConflict(
        "message",
        remote.id,
        localMessage as unknown as EntityWithTimestamp,
        remote as unknown as EntityWithTimestamp
      );
      conflicts.push(conflict);
      const strategy =
        localMessage.sync_status === "pending" ? "local_wins" : "latest_wins";
      const { data } = autoResolve(
        localMessage as unknown as EntityWithTimestamp,
        remote as unknown as EntityWithTimestamp,
        strategy
      );
      resolvedMessages.push(data as unknown as Message);
    } else {
      resolvedMessages.push(remote);
    }
  }

  const nextWatermark = advanceSyncWatermark(lastSyncedAt, candidateTimestamps);

  return {
    projects: resolvedProjects,
    messages: resolvedMessages,
    conflicts,
    lastSyncedAt: nextWatermark,
  };
}

// Get all remote data for initial sync (strictly scoped to userId)
export async function fullPull(userId: string): Promise<PullResult> {
  const { data: projects, error: projectsError } = await supabase
    .from("projects")
    .select("*")
    .eq("clerk_user_id", userId)
    .is("deleted_at", null);

  if (projectsError) throw projectsError;

  const ownedProjects = (projects || []) as Project[];
  const projectIds = ownedProjects.map((p) => p.id);

  let messages: Message[] = [];
  if (projectIds.length > 0) {
    const { data, error: messagesError } = await supabase
      .from("messages")
      .select("*")
      .in("project_id", projectIds);

    if (messagesError) throw messagesError;
    messages = (data || []) as Message[];
  }

  const nextWatermark = advanceSyncWatermark(null, [
    ...ownedProjects.map((p) => p.updated_at),
    ...messages.map((m) => m.created_at),
  ]);

  return {
    projects: ownedProjects,
    messages,
    conflicts: [],
    lastSyncedAt: nextWatermark,
  };
}
