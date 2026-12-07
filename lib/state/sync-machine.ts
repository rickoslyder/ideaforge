// Canonical pure state machines & policy tables for offline-first sync.
// Zero I/O, zero runtime globals. Single source of truth consumed by
// lib/sync/*, stores/sync-store.ts, hooks/use-sync.ts, and exported to Lean 4.

export const SYNC_ENGINE_STATES = [
  "idle",
  "pushing",
  "pulling",
  "resolving",
  "offline",
  "error",
] as const;

export type SyncEngineState = (typeof SYNC_ENGINE_STATES)[number];

export const SYNC_UI_STATES = ["idle", "syncing", "error", "offline"] as const;
export type SyncUiState = (typeof SYNC_UI_STATES)[number];

export const SYNC_ENGINE_TRANSITIONS: Record<
  SyncEngineState,
  readonly SyncEngineState[]
> = {
  idle: ["pushing", "pulling", "offline", "error"],
  pushing: ["idle", "pulling", "offline", "error"],
  pulling: ["idle", "resolving", "offline", "error"],
  resolving: ["idle", "pushing", "offline", "error"],
  offline: ["idle", "pushing", "pulling"],
  error: ["idle", "pushing", "pulling", "offline"],
};

export const SYNC_ENGINE_TO_UI_STATE: Record<SyncEngineState, SyncUiState> = {
  idle: "idle",
  pushing: "syncing",
  pulling: "syncing",
  resolving: "error",
  offline: "offline",
  error: "error",
};

export function canTransitionSyncEngine(
  from: SyncEngineState,
  to: SyncEngineState
): boolean {
  return SYNC_ENGINE_TRANSITIONS[from].includes(to);
}

export const QUEUE_ITEM_STATES = [
  "pending",
  "syncing",
  "synced",
  "failed",
] as const;

export type QueueItemState = (typeof QUEUE_ITEM_STATES)[number];

export const QUEUE_ITEM_TRANSITIONS: Record<
  QueueItemState,
  readonly QueueItemState[]
> = {
  pending: ["syncing", "synced", "failed"],
  syncing: ["pending", "synced", "failed"],
  synced: [],
  failed: [],
};

export function canTransitionQueueItem(
  from: QueueItemState,
  to: QueueItemState
): boolean {
  return QUEUE_ITEM_TRANSITIONS[from].includes(to);
}

export function isQueueItemTerminal(state: QueueItemState): boolean {
  return QUEUE_ITEM_TRANSITIONS[state].length === 0;
}

export const SYNC_RETRY_POLICY = {
  maxRetries: 3,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
  backoffFactor: 2,
} as const;

export function nextQueueStateAfterFailure(
  nextRetryCount: number,
  retryable: boolean,
  maxRetries: number = SYNC_RETRY_POLICY.maxRetries
): QueueItemState {
  if (!retryable || nextRetryCount >= maxRetries) {
    return "failed";
  }
  return "pending";
}

export const SYNC_OPERATIONS = ["create", "update", "delete"] as const;
export type SyncOperation = (typeof SYNC_OPERATIONS)[number];

export type CoalescedOperation = SyncOperation | "drop";

export const QUEUE_COALESCE_TABLE: Record<
  SyncOperation,
  Record<SyncOperation, CoalescedOperation>
> = {
  create: {
    create: "create",
    update: "create",
    delete: "drop",
  },
  update: {
    create: "update",
    update: "update",
    delete: "delete",
  },
  delete: {
    create: "update",
    update: "delete",
    delete: "delete",
  },
};

export function coalesceQueueOperations(
  existing: SyncOperation,
  incoming: SyncOperation
): CoalescedOperation {
  return QUEUE_COALESCE_TABLE[existing][incoming];
}

export const CONFLICT_STRATEGIES = [
  "local_wins",
  "remote_wins",
  "latest_wins",
  "manual",
] as const;

export type ConflictStrategy = (typeof CONFLICT_STRATEGIES)[number];

export const CONFLICT_OUTCOMES = [
  "local_wins",
  "remote_wins",
  "merged",
  "manual",
] as const;

export type ConflictOutcome = (typeof CONFLICT_OUTCOMES)[number];

export type TimestampRelation = "local_newer" | "remote_newer" | "equal";

export const CONFLICT_RESOLUTION_TABLE: Record<
  ConflictStrategy,
  Record<TimestampRelation, ConflictOutcome>
> = {
  local_wins: {
    local_newer: "local_wins",
    remote_newer: "local_wins",
    equal: "local_wins",
  },
  remote_wins: {
    local_newer: "remote_wins",
    remote_newer: "remote_wins",
    equal: "remote_wins",
  },
  latest_wins: {
    local_newer: "local_wins",
    remote_newer: "remote_wins",
    equal: "local_wins",
  },
  manual: {
    local_newer: "manual",
    remote_newer: "manual",
    equal: "manual",
  },
};

export function resolveConflictOutcome(
  strategy: ConflictStrategy,
  relation: TimestampRelation
): ConflictOutcome {
  return CONFLICT_RESOLUTION_TABLE[strategy][relation];
}

export function compareSyncTimestamps(
  localMs: number,
  remoteMs: number
): TimestampRelation {
  if (localMs > remoteMs) return "local_newer";
  if (remoteMs > localMs) return "remote_newer";
  return "equal";
}
