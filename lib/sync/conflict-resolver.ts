import type { SyncConflict } from "@/stores/sync-store";
import {
  compareSyncTimestamps,
  resolveConflictOutcome,
  type ConflictOutcome,
  type ConflictStrategy,
} from "@/lib/state/sync-machine";

export type ConflictResolution = "local" | "remote" | "merge";

export type LegacyOrCanonicalConflictStrategy =
  | ConflictStrategy
  | "latest-wins"
  | "local-wins"
  | "remote-wins";

export interface EntityWithTimestamp {
  id?: string;
  local_id?: string | null;
  updated_at?: string | null;
  created_at?: string | null;
  sync_status?: string | null;
  [key: string]: unknown;
}

function normalizeStrategy(
  strategy: LegacyOrCanonicalConflictStrategy
): ConflictStrategy {
  switch (strategy) {
    case "local-wins":
    case "local_wins":
      return "local_wins";
    case "remote-wins":
    case "remote_wins":
      return "remote_wins";
    case "manual":
      return "manual";
    case "latest-wins":
    case "latest_wins":
    default:
      return "latest_wins";
  }
}

function parseTimestampMs(ts: string | null | undefined): number {
  if (!ts) return 0;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveEntityTimestamp(
  entity: EntityWithTimestamp
): string | null | undefined {
  return entity.updated_at ?? entity.created_at;
}

// Detect if there's a conflict between local and remote versions
export function detectConflict(
  local: EntityWithTimestamp,
  remote: EntityWithTimestamp,
  lastSyncedAt: string | null
): boolean {
  const localHasPending = local.sync_status === "pending";
  if (!lastSyncedAt) {
    return localHasPending && getDifferingFields(local, remote).length > 0;
  }

  const lastSync = parseTimestampMs(lastSyncedAt);
  const localUpdated = parseTimestampMs(resolveEntityTimestamp(local));
  const remoteUpdated = parseTimestampMs(resolveEntityTimestamp(remote));

  return (localUpdated > lastSync || localHasPending) && remoteUpdated > lastSync;
}

// Create a conflict record
export function createConflict(
  entityType: SyncConflict["entityType"],
  entityId: string,
  local: EntityWithTimestamp,
  remote: EntityWithTimestamp
): SyncConflict {
  return {
    id: crypto.randomUUID(),
    entityType,
    entityId,
    localData: local,
    remoteData: remote,
    localUpdatedAt: resolveEntityTimestamp(local) || new Date().toISOString(),
    remoteUpdatedAt: resolveEntityTimestamp(remote) || new Date().toISOString(),
  };
}

// Auto-resolve conflicts deterministically using canonical lib/state/sync-machine policy table
export function autoResolve(
  local: EntityWithTimestamp,
  remote: EntityWithTimestamp,
  strategy: LegacyOrCanonicalConflictStrategy = "latest-wins"
): { winner: "local" | "remote"; outcome: ConflictOutcome; data: EntityWithTimestamp } {
  const canonicalStrategy = normalizeStrategy(strategy);
  const localTime = parseTimestampMs(resolveEntityTimestamp(local));
  const remoteTime = parseTimestampMs(resolveEntityTimestamp(remote));
  const relation = compareSyncTimestamps(localTime, remoteTime);
  const outcome = resolveConflictOutcome(canonicalStrategy, relation);

  if (outcome === "remote_wins") {
    return { winner: "remote", outcome, data: remote };
  }
  return { winner: "local", outcome, data: local };
}

// Monotonic sync watermark advancement: never regresses behind previous or candidate timestamps
export function advanceSyncWatermark(
  previousWatermark: string | null,
  candidateTimestamps: ReadonlyArray<string | null | undefined>,
  nowIso: string = new Date().toISOString()
): string {
  let maxMs = Math.max(parseTimestampMs(previousWatermark), parseTimestampMs(nowIso));
  for (const ts of candidateTimestamps) {
    const ms = parseTimestampMs(ts);
    if (ms > maxMs) {
      maxMs = ms;
    }
  }
  return new Date(maxMs).toISOString();
}

const IGNORED_DIFF_KEYS = new Set([
  "id",
  "local_id",
  "created_at",
  "updated_at",
  "sync_status",
  "last_synced_at",
]);

// Get fields that differ between two versions (prototype-safe)
export function getDifferingFields(
  local: EntityWithTimestamp,
  remote: EntityWithTimestamp
): string[] {
  const differing: string[] = [];
  const allKeys = Array.from(
    new Set([...Object.keys(local), ...Object.keys(remote)])
  );

  for (const key of allKeys) {
    if (IGNORED_DIFF_KEYS.has(key)) continue;
    const localVal = Object.hasOwn(local, key) ? local[key] : undefined;
    const remoteVal = Object.hasOwn(remote, key) ? remote[key] : undefined;
    if (JSON.stringify(localVal) !== JSON.stringify(remoteVal)) {
      differing.push(key);
    }
  }
  return differing;
}
