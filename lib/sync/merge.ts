import type { Project, Message } from "@/lib/db/types";
import {
  compareSyncTimestamps,
  resolveConflictOutcome,
} from "@/lib/state/sync-machine";

const FORBIDDEN_MAP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseTimeMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

// Merge remote data into local storage using canonical conflict policy.
// Protects unsynced local pending edits from silent overwrite on equal timestamps.
export function mergeProjects(
  local: Project[],
  remote: Project[]
): Project[] {
  const merged = new Map<string, Project>();

  // Add local projects by local_id (falling back to id)
  for (const project of local) {
    const key = project.local_id || project.id;
    merged.set(key, project);
  }

  // Merge remote projects
  for (const project of remote) {
    const key = project.local_id || project.id;
    const existing = merged.get(key);

    if (!existing) {
      merged.set(key, project);
      continue;
    }

    const existingTime = parseTimeMs(existing.updated_at);
    const remoteTime = parseTimeMs(project.updated_at);
    const relation = compareSyncTimestamps(existingTime, remoteTime);

    // If local has unpushed edits, never let remote silently overwrite unless explicitly resolved
    const strategy =
      existing.sync_status === "pending" ? "local_wins" : "latest_wins";
    const outcome = resolveConflictOutcome(strategy, relation);

    if (outcome === "remote_wins") {
      merged.set(key, { ...existing, ...project });
    }
  }

  return Array.from(merged.values());
}

export function mergeMessages(
  local: Message[],
  remote: Message[]
): Message[] {
  const merged = new Map<string, Message>();

  for (const message of local) {
    const key = message.local_id || message.id;
    merged.set(key, message);
  }

  // Messages are immutable after creation; reconcile by created_at and pending status
  for (const message of remote) {
    const key = message.local_id || message.id;
    const existing = merged.get(key);

    if (!existing) {
      merged.set(key, message);
      continue;
    }

    const existingTime = parseTimeMs(existing.created_at);
    const remoteTime = parseTimeMs(message.created_at);
    const relation = compareSyncTimestamps(existingTime, remoteTime);
    const strategy =
      existing.sync_status === "pending" ? "local_wins" : "latest_wins";
    const outcome = resolveConflictOutcome(strategy, relation);

    if (outcome === "remote_wins") {
      merged.set(key, { ...existing, ...message });
    }
  }

  return Array.from(merged.values());
}

// Create a prototype-safe lookup map by local_id
export function createLocalIdMap<T extends { local_id?: string | null; id: string }>(
  items: T[]
): Record<string, T> {
  const map: Record<string, T> = Object.create(null);
  for (const item of items) {
    if (item.local_id && !FORBIDDEN_MAP_KEYS.has(item.local_id)) {
      map[item.local_id] = item;
    }
  }
  return Object.assign({}, map);
}
