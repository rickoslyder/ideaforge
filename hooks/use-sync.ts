"use client";

import { useCallback, useEffect, useRef } from "react";
import { useSyncStore } from "@/stores/sync-store";
import {
  claimPendingChanges,
  clearQueue,
  getPendingCount,
  reconcilePushResults,
  recoverStuckSyncingItems,
  releaseClaimedChanges,
  type PushOutcomeItem,
} from "@/lib/sync/queue";
import { canPush, getActiveSyncFlight, runSharedSyncFlight } from "@/lib/sync/network";
import {
  applyPulledEntitiesToLocalDb,
  buildLocalPullPayload,
  type LocalSyncTables,
} from "@/lib/sync/local-bridge";
import { getDb } from "@/lib/local-db/client";
import type { LocalProject, LocalMessage } from "@/lib/local-db/schema";
import type { Project, Message } from "@/lib/db/types";
import { SYNC_ENGINE_TO_UI_STATE } from "@/lib/state/sync-machine";

export function useSync() {
  const {
    syncState,
    lastSyncedAt,
    pendingChanges,
    isOnline,
    conflicts,
    error,
    setSyncState,
    setLastSyncedAt,
    setPendingChanges,
    addConflict,
    removeConflict,
    clearConflicts,
    setError,
    reset,
  } = useSyncStore();

  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  const refreshPendingCount = useCallback(() => {
    setPendingChanges(getPendingCount());
  }, [setPendingChanges]);

  const triggerSync = useCallback(async () => {
    if (!canPush() || getActiveSyncFlight()) return;

    return runSharedSyncFlight(async () => {
      setSyncState(SYNC_ENGINE_TO_UI_STATE.pushing);
      setError(null);

      recoverStuckSyncingItems();
      const { changes, claimedRevisions } = claimPendingChanges();
      if (changes.length === 0) {
        setSyncState(SYNC_ENGINE_TO_UI_STATE.idle);
        return;
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;

      try {
        const response = await fetch("/api/sync/push", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ changes }),
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(`Sync failed: HTTP ${response.status}`);
        }

        const result = (await response.json()) as {
          failed?: number;
          results?: PushOutcomeItem[];
        };
        reconcilePushResults(
          Array.isArray(result.results) ? result.results : [],
          claimedRevisions
        );

        if ((result.failed ?? 0) > 0) {
          setError(`${result.failed} changes failed to sync`);
          setSyncState(SYNC_ENGINE_TO_UI_STATE.error);
        } else {
          setSyncState(SYNC_ENGINE_TO_UI_STATE.idle);
          setLastSyncedAt(new Date().toISOString());
        }

        refreshPendingCount();
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          releaseClaimedChanges(claimedRevisions);
          setSyncState(SYNC_ENGINE_TO_UI_STATE.idle);
          refreshPendingCount();
          return;
        }
        const message = err instanceof Error ? err.message : "Sync failed";
        releaseClaimedChanges(claimedRevisions, message);
        setError(message);
        setSyncState(SYNC_ENGINE_TO_UI_STATE.error);
        refreshPendingCount();
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      }
    });
  }, [setSyncState, setError, setLastSyncedAt, refreshPendingCount]);

  const pullFromRemote = useCallback(
    async (fullSync = false) => {
      if (!isOnline || getActiveSyncFlight()) return;

      return runSharedSyncFlight(async () => {
        setSyncState(SYNC_ENGINE_TO_UI_STATE.pulling);
        setError(null);

        const controller = new AbortController();
        abortControllerRef.current = controller;

        try {
          let localDb: LocalSyncTables | null = null;
          let localProjects: LocalProject[] = [];
          let localMessages: LocalMessage[] = [];

          try {
            localDb = getDb();
            [localProjects, localMessages] = await Promise.all([
              localDb.projects.toArray(),
              localDb.messages.toArray(),
            ]);
          } catch {
            localDb = null;
          }

          const localData = buildLocalPullPayload(localProjects, localMessages);

          const response = await fetch("/api/sync/pull", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              lastSyncedAt: fullSync ? null : lastSyncedAt,
              fullSync,
              localData,
            }),
            signal: controller.signal,
          });

          if (!response.ok) {
            throw new Error(`Pull failed: ${response.statusText || response.status}`);
          }

          const result = (await response.json()) as {
            projects?: Project[];
            messages?: Message[];
            conflicts?: Parameters<typeof addConflict>[0][];
            lastSyncedAt?: string;
          };

          if (localDb) {
            const pulledProjects = Array.isArray(result.projects) ? result.projects : [];
            const pulledMessages = Array.isArray(result.messages) ? result.messages : [];
            if (pulledProjects.length > 0 || pulledMessages.length > 0) {
              await applyPulledEntitiesToLocalDb(
                localDb,
                localProjects,
                localMessages,
                pulledProjects,
                pulledMessages
              );
            }
          }

          for (const conflict of result.conflicts || []) {
            addConflict(conflict);
          }

          if (result.lastSyncedAt) {
            setLastSyncedAt(result.lastSyncedAt);
          }
          setSyncState(
            (result.conflicts?.length ?? 0) > 0
              ? SYNC_ENGINE_TO_UI_STATE.resolving
              : SYNC_ENGINE_TO_UI_STATE.idle
          );
        } catch (err) {
          if (err instanceof Error && err.name === "AbortError") {
            setSyncState(SYNC_ENGINE_TO_UI_STATE.idle);
            return;
          }
          const message = err instanceof Error ? err.message : "Pull failed";
          setError(message);
          setSyncState(SYNC_ENGINE_TO_UI_STATE.error);
        } finally {
          if (abortControllerRef.current === controller) {
            abortControllerRef.current = null;
          }
        }
      });
    },
    [isOnline, lastSyncedAt, setSyncState, setError, setLastSyncedAt, addConflict]
  );

  const resolveConflict = useCallback(
    (conflictId: string) => {
      removeConflict(conflictId);
      if (conflicts.length <= 1) {
        setSyncState(SYNC_ENGINE_TO_UI_STATE.idle);
      }
    },
    [conflicts.length, removeConflict, setSyncState]
  );

  const clearAllData = useCallback(() => {
    clearQueue();
    clearConflicts();
    reset();
    setPendingChanges(0);
  }, [clearConflicts, reset, setPendingChanges]);

  return {
    // State
    syncState,
    lastSyncedAt,
    pendingChanges,
    isOnline,
    conflicts,
    error,
    hasConflicts: conflicts.length > 0,
    isSyncing: syncState === "syncing",

    // Actions
    triggerSync,
    pullFromRemote,
    resolveConflict,
    clearAllData,
    refreshPendingCount,
  };
}
