import {
  QUEUE_ITEM_STATES,
  SYNC_RETRY_POLICY,
  canTransitionQueueItem,
  coalesceQueueOperations,
  isQueueItemTerminal,
  nextQueueStateAfterFailure,
  type QueueItemState,
  type SyncOperation,
} from "@/lib/state/sync-machine";

export type { QueueItemState, SyncOperation };

export interface QueuedChange {
  id: string;
  entityType: "project" | "message" | "attachment";
  entityId: string;
  localId: string;
  operation: SyncOperation;
  data: unknown;
  createdAt: string;
  retryCount: number;
  status?: QueueItemState;
  revision?: number;
  lastError?: string;
}

export interface PushOutcomeItem {
  changeId: string;
  success: boolean;
  retryable?: boolean;
  error?: string;
}

const QUEUE_KEY = "ideaforge-sync-queue";

function normalizeItem(raw: QueuedChange): QueuedChange {
  const retryCount =
    typeof raw.retryCount === "number" && Number.isFinite(raw.retryCount) && raw.retryCount >= 0
      ? Math.floor(raw.retryCount)
      : 0;
  const status: QueueItemState =
    raw.status && (QUEUE_ITEM_STATES as readonly string[]).includes(raw.status)
      ? raw.status
      : retryCount >= SYNC_RETRY_POLICY.maxRetries
        ? "failed"
        : "pending";
  const revision =
    typeof raw.revision === "number" && Number.isFinite(raw.revision) && raw.revision >= 1
      ? Math.floor(raw.revision)
      : 1;

  return {
    ...raw,
    retryCount,
    status,
    revision,
  };
}

// Get all queued changes
export function getQueuedChanges(): QueuedChange[] {
  if (typeof window === "undefined") return [];

  try {
    const stored = localStorage.getItem(QUEUE_KEY);
    if (!stored) return [];
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return (parsed as QueuedChange[]).map(normalizeItem);
  } catch {
    return [];
  }
}

// Save queue to localStorage
function saveQueue(queue: QueuedChange[]): void {
  if (typeof window === "undefined") return;

  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  } catch (error) {
    console.error("Failed to save sync queue:", error);
  }
}

function mergePayloadData(existing: unknown, incoming: unknown): unknown {
  if (
    existing &&
    typeof existing === "object" &&
    !Array.isArray(existing) &&
    incoming &&
    typeof incoming === "object" &&
    !Array.isArray(incoming)
  ) {
    return {
      ...(existing as Record<string, unknown>),
      ...(incoming as Record<string, unknown>),
    };
  }
  return incoming;
}

// Add a change to the queue using canonical operation coalescing
export function queueChange(
  change: Omit<QueuedChange, "id" | "createdAt" | "retryCount" | "status" | "revision">
): QueuedChange {
  const queue = getQueuedChanges();

  const existingIndex = queue.findIndex(
    (c) =>
      c.entityType === change.entityType &&
      c.localId === change.localId &&
      c.status !== "synced"
  );

  const now = new Date().toISOString();
  const newChange: QueuedChange = {
    ...change,
    id: crypto.randomUUID(),
    createdAt: now,
    retryCount: 0,
    status: "pending",
    revision: 1,
  };

  if (existingIndex >= 0) {
    const existing = queue[existingIndex];
    const coalesced = coalesceQueueOperations(existing.operation, change.operation);
    const nextRevision = (existing.revision ?? 1) + 1;

    if (coalesced === "drop" && existing.status !== "syncing") {
      queue.splice(existingIndex, 1);
      saveQueue(queue);
      return { ...newChange, status: "synced" };
    }

    const effectiveOp: SyncOperation =
      coalesced === "drop" ? "delete" : coalesced;

    const shouldMergePayload =
      effectiveOp === "create" ||
      (existing.operation === "update" && effectiveOp === "update");

    const merged: QueuedChange = {
      ...existing,
      operation: effectiveOp,
      data: shouldMergePayload
        ? mergePayloadData(existing.data, change.data)
        : change.data,
      createdAt: now,
      status: "pending",
      retryCount: 0,
      revision: nextRevision,
      lastError: undefined,
    };
    queue[existingIndex] = merged;
    saveQueue(queue);
    return merged;
  }

  queue.push(newChange);
  saveQueue(queue);
  return newChange;
}

/**
 * Recover any persisted "syncing" items orphaned by a tab reload or crash mid-push,
 * transitioning them safely back to "pending" via canonical queue transitions.
 */
export function recoverStuckSyncingItems(): number {
  const queue = getQueuedChanges();
  let recoveredCount = 0;

  const updated = queue.map((item) => {
    if (item.status === "syncing" && canTransitionQueueItem("syncing", "pending")) {
      recoveredCount++;
      return { ...item, status: "pending" as QueueItemState };
    }
    return item;
  });

  if (recoveredCount > 0) {
    saveQueue(updated);
  }
  return recoveredCount;
}

/**
 * Atomically claim retryable pending changes by transitioning pending -> syncing.
 * Returns the claimed batch alongside their revision numbers to guard against concurrent local edits.
 */
export function claimPendingChanges(
  maxRetries: number = SYNC_RETRY_POLICY.maxRetries
): { changes: QueuedChange[]; claimedRevisions: Map<string, number> } {
  const queue = getQueuedChanges();
  const claimed: QueuedChange[] = [];
  const claimedRevisions = new Map<string, number>();

  const updated = queue.map((item) => {
    const status = item.status ?? "pending";
    if (
      status === "pending" &&
      item.retryCount < maxRetries &&
      canTransitionQueueItem(status, "syncing")
    ) {
      const next: QueuedChange = { ...item, status: "syncing" };
      claimed.push(next);
      claimedRevisions.set(next.id, next.revision ?? 1);
      return next;
    }
    return item;
  });

  if (claimed.length > 0) {
    saveQueue(updated);
  }

  return { changes: claimed, claimedRevisions };
}

/**
 * Reconcile server push outcomes back into the local queue.
 * - Succeeded items whose revision was not mutated during push transition to synced and are removed.
 * - Items mutated concurrently during push remain pending so new local edits are never lost.
 * - Failed items increment retryCount and either return to pending or quarantine in failed.
 */
export function reconcilePushResults(
  results: readonly PushOutcomeItem[],
  claimedRevisions?: ReadonlyMap<string, number>,
  maxRetries: number = SYNC_RETRY_POLICY.maxRetries
): { syncedCount: number; retriedCount: number; quarantinedCount: number } {
  const queue = getQueuedChanges();
  const resultById = new Map(results.map((r) => [r.changeId, r]));

  let syncedCount = 0;
  let retriedCount = 0;
  let quarantinedCount = 0;

  const nextQueue: QueuedChange[] = [];

  for (const item of queue) {
    const outcome = resultById.get(item.id);
    if (!outcome) {
      // If an item was claimed in this batch but missing from server results (partial failure),
      // return it to pending safely.
      if (claimedRevisions?.has(item.id) && item.status === "syncing") {
        nextQueue.push({ ...item, status: "pending" });
      } else {
        nextQueue.push(item);
      }
      continue;
    }

    const expectedRevision = claimedRevisions?.get(item.id);
    const currentRevision = item.revision ?? 1;
    const editedConcurrently =
      expectedRevision !== undefined && currentRevision !== expectedRevision;

    if (outcome.success) {
      if (editedConcurrently) {
        // Newer local edit happened while this push was in flight: keep pending!
        nextQueue.push({ ...item, status: "pending" });
      } else {
        syncedCount++;
        // Transitioned to synced -> remove from active queue
      }
      continue;
    }

    // Failure path
    if (editedConcurrently) {
      nextQueue.push({ ...item, status: "pending" });
      continue;
    }

    const currentStatus = item.status ?? "pending";
    const nextRetryCount = item.retryCount + 1;
    const retryable = outcome.retryable !== false;
    const nextStatus = nextQueueStateAfterFailure(
      nextRetryCount,
      retryable,
      maxRetries
    );

    const safeNextStatus: QueueItemState = canTransitionQueueItem(
      currentStatus,
      nextStatus
    )
      ? nextStatus
      : isQueueItemTerminal(currentStatus)
        ? currentStatus
        : "failed";

    if (safeNextStatus === "failed") {
      quarantinedCount++;
    } else {
      retriedCount++;
    }

    nextQueue.push({
      ...item,
      retryCount: nextRetryCount,
      status: safeNextStatus,
      lastError: outcome.error,
    });
  }

  saveQueue(nextQueue);
  return { syncedCount, retriedCount, quarantinedCount };
}

/**
 * Release any stuck "syncing" items back to "pending" (e.g., on abort or network failure).
 */
export function releaseClaimedChanges(
  claimedRevisions: ReadonlyMap<string, number>,
  error?: string,
  maxRetries: number = SYNC_RETRY_POLICY.maxRetries
): void {
  if (claimedRevisions.size === 0) return;
  const queue = getQueuedChanges();

  const updated = queue.map((item) => {
    if (!claimedRevisions.has(item.id)) return item;
    if (item.status !== "syncing") return item;

    const nextRetryCount = error ? item.retryCount + 1 : item.retryCount;
    const nextStatus = error
      ? nextQueueStateAfterFailure(nextRetryCount, true, maxRetries)
      : "pending";

    return {
      ...item,
      retryCount: nextRetryCount,
      status: nextStatus,
      lastError: error ?? item.lastError,
    };
  });

  saveQueue(updated);
}

// Remove a change from the queue
export function removeFromQueue(changeId: string): void {
  const queue = getQueuedChanges();
  const filtered = queue.filter((c) => c.id !== changeId);
  saveQueue(filtered);
}

// Update retry count for a failed change using canonical retry/quarantine policy
export function markChangeRetried(
  changeId: string,
  error?: string,
  retryable: boolean = true,
  maxRetries: number = SYNC_RETRY_POLICY.maxRetries
): void {
  const queue = getQueuedChanges();
  const index = queue.findIndex((c) => c.id === changeId);

  if (index >= 0) {
    const current = queue[index];
    const nextRetryCount = current.retryCount + 1;
    const nextStatus = nextQueueStateAfterFailure(
      nextRetryCount,
      retryable,
      maxRetries
    );

    queue[index] = {
      ...current,
      retryCount: nextRetryCount,
      status: nextStatus,
      lastError: error,
    };
    saveQueue(queue);
  }
}

// Clear the entire queue
export function clearQueue(): void {
  if (typeof window === "undefined") return;
  localStorage.removeItem(QUEUE_KEY);
}

// Get count of pending/syncing (non-terminal) changes
export function getPendingCount(): number {
  return getQueuedChanges().filter(
    (c) => (c.status ?? "pending") === "pending" || c.status === "syncing"
  ).length;
}

// Get changes that are pending and have not exceeded max retries
export function getRetryableChanges(
  maxRetries: number = SYNC_RETRY_POLICY.maxRetries
): QueuedChange[] {
  return getQueuedChanges().filter(
    (c) => (c.status ?? "pending") === "pending" && c.retryCount < maxRetries
  );
}

// Get quarantined poison items
export function getQuarantinedChanges(): QueuedChange[] {
  return getQueuedChanges().filter((c) => c.status === "failed");
}
