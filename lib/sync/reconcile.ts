import type { Attachment, Message, Project } from "@/lib/db/types";
import { getDb } from "@/lib/local-db/client";
import type {
  LocalProject,
  LocalAttachment,
  SyncQueueItem,
} from "@/lib/local-db/schema";
import {
  fromSyncMessage,
  fromSyncProject,
  toSyncMessage,
  toSyncProject,
} from "./local-bridge";
import { createConflict, type EntityWithTimestamp } from "./conflict-resolver";
import type { SyncConflict } from "@/stores/sync-store";
import type { PushResult } from "./push";

type Table = "projects" | "attachments" | "messages";
type Cursor = { time: string; id: string };
export type Snapshot = {
  projects: Project[];
  messages: Message[];
  attachments: Attachment[];
};

async function post<T>(
  action: string,
  payload: unknown,
  signal: AbortSignal,
): Promise<T> {
  const res = await fetch("/api/sync/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) throw Error("Sync " + action + " failed (" + res.status + ")");
  return res.json();
}
export async function scan<T extends { id: string }>(
  user: string,
  table: Table,
  signal: AbortSignal,
) {
  let cursor: Cursor | null = null;
  const rows = new Map<string, T>();
  const seen = new Set<string>();
  do {
    const page: { user: string; rows: T[]; next: Cursor | null } = await post(
      "pull",
      { table, cursor },
      signal,
    );
    if (
      page.user !== user ||
      !Array.isArray(page.rows) ||
      page.next === undefined
    )
      throw Error("Invalid account or incomplete page");
    for (const row of page.rows) {
      if (!row.id) throw Error("Incomplete row");
      rows.set(row.id, row);
    }
    if (page.next !== null) {
      if (
        !page.next ||
        !page.next.id ||
        !page.next.time ||
        !page.rows.length ||
        page.rows.at(-1)?.id !== page.next.id ||
        seen.has(page.next.id)
      )
        throw Error("Invalid or repeated page");
      seen.add(page.next.id);
    }
    cursor = page.next;
  } while (cursor);
  return Array.from(rows.values());
}

function fields(p: Project) {
  return [
    p.name,
    p.initial_idea,
    p.current_phase,
    p.request_content,
    p.spec_content,
    p.spec_config,
    p.plan_content,
    !!p.deleted_at,
  ];
}
function canonical(value: unknown) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((key) => [key, v[key]]),
        )
      : v,
  );
}
function equal(a: Project, b: Project) {
  return canonical(fields(a)) === canonical(fields(b));
}

export function mergeProject(
  old: LocalProject | undefined,
  row: Project,
): LocalProject {
  if (old && old.clerkUserId !== row.clerk_user_id)
    throw Error("Project belongs to another account");
  if (old?.syncStatus === "pending" && !equal(toSyncProject(old), row)) {
    return old.serverVersion === row.updated_at
      ? old
      : { ...old, remoteConflict: row };
  }
  return {
    ...fromSyncProject(row, old),
    syncStatus: "synced",
    serverVersion: row.updated_at,
    recovery: old?.recovery,
  };
}

function fromAttachment(
  row: Attachment,
  projectLocalId: string,
): LocalAttachment {
  return {
    localId: row.local_id || row.id,
    remoteId: row.id,
    projectLocalId,
    type: row.type,
    name: row.name,
    originalFilename: row.original_filename ?? undefined,
    mimeType: row.mime_type ?? undefined,
    sizeBytes: row.size_bytes ?? undefined,
    storagePath: row.storage_path ?? undefined,
    sourceUrl: row.source_url ?? undefined,
    extractedContent: row.extracted_content ?? undefined,
    extractionStatus: row.extraction_status,
    createdAt: new Date(row.created_at),
    syncStatus: "synced",
  };
}

// Fetch all three sets first. Re-read pending local edits inside the write
// transaction and publish the server cursor only after it commits.
export async function applySnapshot(user: string, snapshot: Snapshot) {
  const db = getDb();
  return db.transaction(
    "rw",
    db.projects,
    db.messages,
    db.attachments,
    db.syncQueue,
    async () => {
      const owners = new Map<string, string>();
      const localIds = new Set<string>();
      const conflicts: SyncConflict[] = [];
      const deleted = new Set(
        (await db.syncQueue.where("operation").equals("delete").toArray())
          .filter((x) => x.table === "attachments")
          .map((x) => x.localId),
      );
      let applied = 0;
      for (const row of snapshot.projects) {
        if (row.clerk_user_id !== user) throw Error("Account mismatch");
        const key = row.local_id || row.id,
          old = await db.projects.get(key);
        if (localIds.has(key))
          throw Error(
            "Duplicate remote project identity. Reconcile before continuing.",
          );
        localIds.add(key);
        const p = mergeProject(old, row);
        owners.set(row.id, key);
        if (p.remoteConflict) {
          conflicts.push(
            createConflict(
              "project",
              key,
              toSyncProject(p) as unknown as EntityWithTimestamp,
              row as unknown as EntityWithTimestamp,
            ),
          );
        }
        if (
          !old ||
          old.serverVersion !== row.updated_at ||
          old.syncStatus !== p.syncStatus ||
          p.remoteConflict
        ) {
          await db.projects.put(p);
          applied++;
        }
      }
      for (const row of snapshot.messages) {
        const parent = owners.get(row.project_id);
        if (!parent) continue;
        const key = row.local_id || row.id,
          old = await db.messages.get(key);
        if (old && old.projectLocalId !== parent)
          throw Error("Message identity mismatch");
        if (
          !old ||
          (old.syncStatus === "synced" &&
            (old.content !== row.content || old.remoteId !== row.id))
        ) {
          await db.messages.put({
            ...fromSyncMessage(row, owners),
            syncStatus: "synced",
          });
          applied++;
        }
      }
      for (const row of snapshot.attachments) {
        const parent = owners.get(row.project_id),
          key = row.local_id || row.id;
        if (!parent || deleted.has(key)) continue;
        const old = await db.attachments.get(key);
        if (old && old.projectLocalId !== parent)
          throw Error("Attachment identity mismatch");
        if (
          !old ||
          (old.syncStatus === "synced" &&
            (old.remoteId !== row.id ||
              old.name !== row.name ||
              old.extractionStatus !== row.extraction_status ||
              old.extractedContent !== (row.extracted_content ?? undefined)))
        ) {
          await db.attachments.put(fromAttachment(row, parent));
          applied++;
        }
      }
      for (const table of ["messages", "attachments"] as const) {
        const present = new Set(snapshot[table].map((r) => r.id));
        for (const item of await db[table].toArray()) {
          if (
            localIds.has(item.projectLocalId) &&
            item.syncStatus === "synced" &&
            item.remoteId &&
            !present.has(item.remoteId)
          ) {
            await db[table].delete(item.localId);
            applied++;
          }
        }
      }
      const stamps = [
        ...snapshot.projects.map((p) => p.updated_at),
        ...snapshot.messages.map((m) => m.created_at),
        ...snapshot.attachments.map((a) => a.created_at),
      ];
      return {
        conflicts,
        applied,
        cursor: stamps.sort((a, b) => Date.parse(b) - Date.parse(a))[0],
      };
    },
  );
}

export async function decide(
  user: string,
  conflict: SyncConflict,
  side: "local" | "remote",
) {
  const db = getDb();
  await db.transaction("rw", db.projects, db.syncQueue, async () => {
    const p = await db.projects.get(conflict.entityId);
    const remote = p?.remoteConflict;
    if (
      !p ||
      !remote ||
      p.clerkUserId !== user ||
      remote.updated_at !== conflict.remoteUpdatedAt ||
      !equal(toSyncProject(p), conflict.localData as Project)
    )
      throw Error("Draft changed. Sync again before choosing.");
    const recovery = [
      ...(p.recovery || []),
      { savedAt: new Date().toISOString(), local: toSyncProject(p), remote },
    ].slice(-10);
    const next = side === "remote" ? fromSyncProject(remote, p) : p;
    await db.projects.put({
      ...next,
      recovery,
      remoteId: remote.id,
      remoteConflict: undefined,
      serverVersion: remote.updated_at,
      syncStatus: side === "remote" ? "synced" : "pending",
    });
    if (side === "remote")
      await db.syncQueue.where("localId").equals(p.localId).delete();
  });
}

async function push(
  user: string,
  entityType: string,
  localId: string,
  operation: string,
  data: unknown,
  signal: AbortSignal,
) {
  const id = crypto.randomUUID();
  const response = await post<{ results: PushResult[] }>(
    "push",
    {
      owner: user,
      changes: [
        { id, entityType, localId, entityId: localId, operation, data },
      ],
    },
    signal,
  );
  const r = response.results?.find((x) => x.changeId === id);
  if (!r?.success) throw Error(r?.error || "Change was not acknowledged");
  return r;
}

export async function syncDrafts(
  user: string,
  signal: AbortSignal,
  pullOnly = false,
) {
  const db = getDb();
  const projects = await scan<Project>(user, "projects", signal);
  const messages = await scan<Message>(user, "messages", signal);
  const attachments = await scan<Attachment>(user, "attachments", signal);
  signal.throwIfAborted();
  const result = await applySnapshot(user, { projects, messages, attachments });
  const owned = await db.projects.where("clerkUserId").equals(user).toArray();
  const byLocal = new Map(owned.map((p) => [p.localId, p]));
  let pushed = 0;
  const queue = await db.syncQueue.toArray();
  function belongs(item: SyncQueueItem) {
    return byLocal.has(
      item.table === "projects"
        ? item.localId
        : String(item.data.projectLocalId),
    );
  }
  const pending = queue.filter(belongs);
  if (pullOnly) return { ...result, pushed, pending: pending.length };
  for (const p of owned) {
    if (p.remoteConflict || p.syncStatus !== "pending") continue;
    const response = await push(
      user,
      "project",
      p.localId,
      p.deletedAt ? "delete" : p.remoteId ? "update" : "create",
      {
        ...toSyncProject(p),
        remoteId: p.remoteId,
        baseVersion: p.serverVersion ?? null,
      },
      signal,
    );
    if (!response.version || !response.entityId)
      throw Error("Server did not acknowledge a project revision");
    const ids = pending
      .filter((i) => i.table === "projects" && i.localId === p.localId)
      .map((i) => i.id);
    await db.transaction("rw", db.projects, db.syncQueue, async () => {
      const now = await db.projects.get(p.localId);
      if (!now || now.clerkUserId !== user) return;
      const same = equal(toSyncProject(p), toSyncProject(now));
      await db.projects.update(p.localId, {
        remoteId: response.entityId,
        serverVersion: response.version,
        syncStatus: same ? "synced" : "pending",
      });
      if (same) await db.syncQueue.bulkDelete(ids);
    });
    p.remoteId = response.entityId;
    pushed++;
  }
  for (const item of pending) {
    if (item.table === "projects") {
      const p = byLocal.get(item.localId);
      if (p?.syncStatus === "synced" && !p.remoteConflict)
        await db.syncQueue.delete(item.id);
      continue;
    }
    const parent = byLocal.get(String(item.data.projectLocalId));
    if (!parent?.remoteId || parent.remoteConflict) continue;
    if (parent.deletedAt) {
      await db.syncQueue.delete(item.id);
      continue;
    }
    if (!(await db.syncQueue.get(item.id))) continue;
    const a = item.data as unknown as LocalAttachment;
    const data =
      item.table === "messages"
        ? toSyncMessage(
            item.data as unknown as import("@/lib/local-db/schema").LocalMessage,
            new Map([[parent.localId, parent.remoteId]]),
          )
        : {
            project_id: parent.remoteId,
            type: a.type,
            name: a.name,
            original_filename: a.originalFilename,
            mime_type: a.mimeType,
            size_bytes: a.sizeBytes,
            source_url: a.sourceUrl,
            extracted_content: a.extractedContent,
            extraction_status: a.extractionStatus,
          };
    const r = await push(
      user,
      item.table === "messages" ? "message" : "attachment",
      item.localId,
      item.operation === "delete" ? "delete" : a.remoteId ? "update" : "create",
      data,
      signal,
    );
    await db.transaction(
      "rw",
      db.messages,
      db.attachments,
      db.syncQueue,
      async () => {
        if (!(await db.syncQueue.get(item.id))) return;
        if (item.operation !== "delete")
          await db[item.table as "messages" | "attachments"].update(
            item.localId,
            { syncStatus: "synced", remoteId: r.entityId },
          );
        await db.syncQueue.delete(item.id);
      },
    );
    pushed++;
  }
  return {
    ...result,
    pushed,
    pending: (await db.syncQueue.toArray()).filter(belongs).length,
  };
}
