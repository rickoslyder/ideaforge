"use client";

import { useState, useEffect } from "react";
import { withHistory } from "../implementation";
import { liveQuery } from "dexie";
import { useAuth } from "@clerk/nextjs";
import { nanoid } from "nanoid";
import { getDb } from "./client";
import type {
  LocalProject,
  LocalMessage,
  LocalAttachment,
  SyncQueueItem,
} from "./schema";
import type { Phase, SpecConfig } from "@/lib/db/types";

// SSR-safe hook wrapper
function useClientSideQuery<T>(
  queryFn: () => Promise<T>,
  deps: unknown[],
  defaultValue: T,
): T {
  const [data, setData] = useState<T>(defaultValue);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const subscription = liveQuery(queryFn).subscribe({
      next: setData,
      error: (err) => console.error("Query error", err),
    });
    return () => subscription.unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return data;
}

// Project hooks

export function useLocalProjects(userId: string) {
  return useClientSideQuery(
    async () => {
      const projects = await getDb()
        .projects.where("clerkUserId")
        .equals(userId)
        .filter((p) => !p.deletedAt)
        .sortBy("updatedAt");
      return projects.reverse();
    },
    [userId],
    [] as LocalProject[],
  );
}

export function useLocalProject(localId: string) {
  const { userId } = useAuth();
  return useClientSideQuery(
    async () => {
      const p = await getDb().projects.get(localId);
      return p && p.clerkUserId === userId && !p.deletedAt ? p : undefined;
    },
    [localId, userId],
    undefined,
  );
}

// Message hooks

export function useLocalMessages(projectLocalId: string, phase: Phase) {
  return useClientSideQuery(
    () =>
      getDb()
        .messages.where("[projectLocalId+phase]")
        .equals([projectLocalId, phase])
        .sortBy("createdAt"),
    [projectLocalId, phase],
    [] as LocalMessage[],
  );
}

// Attachment hooks

export function useLocalAttachments(projectLocalId: string) {
  return useClientSideQuery(
    () =>
      getDb()
        .attachments.where("projectLocalId")
        .equals(projectLocalId)
        .sortBy("createdAt"),
    [projectLocalId],
    [] as LocalAttachment[],
  );
}

// Sync queue hooks

export function useSyncQueue() {
  return useClientSideQuery(
    () => getDb().syncQueue.orderBy("createdAt").toArray(),
    [],
    [] as SyncQueueItem[],
  );
}

export function usePendingSyncCount() {
  return useClientSideQuery(() => getDb().syncQueue.count(), [], 0);
}

// CRUD operations with sync queue

export async function createLocalProject(
  userId: string,
  data: { name: string; initialIdea?: string },
): Promise<LocalProject> {
  const db = getDb();
  const now = new Date();
  const localId = nanoid();

  const project: LocalProject = {
    localId,
    clerkUserId: userId,
    name: data.name,
    initialIdea: data.initialIdea,
    currentPhase: "request",
    createdAt: now,
    updatedAt: now,
    syncStatus: "pending",
  };

  await db.transaction("rw", db.projects, db.syncQueue, async () => {
    await db.projects.add(project);

    // Queue for sync
    await queueSync("projects", "insert", localId, project);
  });
  return project;
}

export async function updateLocalProject(
  localId: string,
  updates: Partial<Omit<LocalProject, "localId" | "clerkUserId" | "createdAt">>,
  expected?: LocalProject,
): Promise<void> {
  const db = getDb();
  const now = new Date();

  await db.transaction("rw", db.projects, db.syncQueue, async () => {
    const current = await db.projects.get(localId);
    if (!current || current.deletedAt) throw Error("Project unavailable");
    if (
      expected &&
      (current.updatedAt.getTime() !== expected.updatedAt.getTime() ||
        current.serverVersion !== expected.serverVersion ||
        current.clerkUserId !== expected.clerkUserId)
    )
      throw Error("Project changed. Review the latest draft before saving.");
    await db.projects.update(localId, {
      ...withHistory(current, updates),
      updatedAt: now,
      syncStatus: "pending",
    });

    const project = await db.projects.get(localId);
    if (project) {
      await queueSync("projects", "update", localId, project);
    }
  });
}

export async function updateProjectPhase(
  localId: string,
  phase: Phase,
  content?: string,
): Promise<void> {
  const updates: Partial<LocalProject> = {
    currentPhase: phase,
  };

  if (phase === "spec" && content) {
    updates.requestContent = content;
  } else if (phase === "plan" && content) {
    updates.specContent = content;
  }

  await updateLocalProject(localId, updates);
}

export async function deleteLocalProject(localId: string): Promise<void> {
  const db = getDb();
  const now = new Date();

  // Soft delete
  await db.transaction("rw", db.projects, db.syncQueue, async () => {
    await db.projects.update(localId, {
      deletedAt: now,
      updatedAt: now,
      syncStatus: "pending",
    });

    const project = await db.projects.get(localId);
    if (project) {
      await queueSync("projects", "delete", localId, project);
    }
  });
}

export async function createLocalMessage(
  projectLocalId: string,
  data: Omit<
    LocalMessage,
    "localId" | "projectLocalId" | "createdAt" | "syncStatus"
  >,
): Promise<LocalMessage> {
  const db = getDb();
  const localId = nanoid();

  const message: LocalMessage = {
    ...data,
    localId,
    projectLocalId,
    createdAt: new Date(),
    syncStatus: "pending",
  };

  await db.transaction("rw", db.messages, db.syncQueue, async () => {
    await db.messages.add(message);
    await queueSync("messages", "insert", localId, message);
  });
  return message;
}

export async function createLocalAttachment(
  projectLocalId: string,
  data: Omit<
    LocalAttachment,
    "localId" | "projectLocalId" | "createdAt" | "syncStatus"
  >,
): Promise<LocalAttachment> {
  const db = getDb();
  const localId = nanoid();

  const attachment: LocalAttachment = {
    ...data,
    localId,
    projectLocalId,
    createdAt: new Date(),
    syncStatus: "pending",
  };

  await db.transaction("rw", db.attachments, db.syncQueue, async () => {
    await db.attachments.add(attachment);
    await queueSync("attachments", "insert", localId, attachment);
  });
  return attachment;
}

export async function updateLocalAttachment(
  localId: string,
  updates: Partial<
    Omit<LocalAttachment, "localId" | "projectLocalId" | "createdAt">
  >,
): Promise<void> {
  const db = getDb();

  await db.transaction("rw", db.attachments, db.syncQueue, async () => {
    await db.attachments.update(localId, {
      ...updates,
      syncStatus: "pending",
    });

    const attachment = await db.attachments.get(localId);
    if (attachment) {
      await queueSync("attachments", "update", localId, attachment);
    }
  });
}

export async function deleteLocalAttachment(localId: string): Promise<void> {
  const db = getDb();
  const attachment = await db.attachments.get(localId);

  if (attachment) {
    await db.transaction("rw", db.attachments, db.syncQueue, async () => {
      await db.attachments.delete(localId);
      await queueSync("attachments", "delete", localId, attachment);
    });
  }
}

// Sync queue helpers

async function queueSync(
  table: SyncQueueItem["table"],
  operation: SyncQueueItem["operation"],
  localId: string,
  data: LocalProject | LocalMessage | LocalAttachment,
): Promise<void> {
  const db = getDb();

  // Remove any existing pending operations for this item
  await db.syncQueue.where("localId").equals(localId).delete();

  const queueItem: SyncQueueItem = {
    id: nanoid(),
    table,
    operation,
    localId,
    data: data as unknown as Record<string, unknown>,
    attempts: 0,
    createdAt: new Date(),
  };

  await db.syncQueue.add(queueItem);
}

export async function removeSyncQueueItem(id: string): Promise<void> {
  await getDb().syncQueue.delete(id);
}

export async function updateSyncQueueItem(
  id: string,
  updates: Partial<Pick<SyncQueueItem, "attempts" | "lastAttempt" | "error">>,
): Promise<void> {
  await getDb().syncQueue.update(id, updates);
}

// Bulk operations for sync

export async function markProjectSynced(
  localId: string,
  remoteId: string,
): Promise<void> {
  await getDb().projects.update(localId, {
    remoteId,
    syncStatus: "synced",
    lastSyncedAt: new Date(),
  });
}

export async function markMessageSynced(
  localId: string,
  remoteId: string,
): Promise<void> {
  await getDb().messages.update(localId, {
    remoteId,
    syncStatus: "synced",
  });
}

export async function markAttachmentSynced(
  localId: string,
  remoteId: string,
): Promise<void> {
  await getDb().attachments.update(localId, {
    remoteId,
    syncStatus: "synced",
  });
}
