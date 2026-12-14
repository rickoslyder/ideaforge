"use client";
import { useAuth } from "@clerk/nextjs";
import { useCallback, useEffect, useRef } from "react";
import { useSyncStore } from "@/stores/sync-store";
import { canPush, runSharedSyncFlight } from "@/lib/sync/network";
import { syncDrafts } from "@/lib/sync/reconcile";

export function useSync() {
  const { userId } = useAuth();
  const store = useSyncStore();
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), [userId]);
  const sync = useCallback(
    (pullOnly: boolean) => {
      if (!userId || !canPush()) return;
      return runSharedSyncFlight(async () => {
        const controller = new AbortController();
        abort.current = controller;
        useSyncStore.setState({ syncState: "syncing", error: null });
        try {
          const run = () => syncDrafts(userId, controller.signal, pullOnly);
          const result = navigator.locks
            ? await navigator.locks.request("ideaforge-sync:" + userId, run)
            : await run();
          if (controller.signal.aborted) return;
          useSyncStore.setState({
            syncState: "idle",
            conflicts: result.conflicts,
            pendingChanges: result.pending,
            pulled: result.applied,
            lastSyncedAt: result.cursor ?? null,
            ...(result.pushed
              ? { lastPushedAt: new Date().toISOString() }
              : {}),
          });
        } catch (e) {
          if (!controller.signal.aborted)
            useSyncStore.setState({
              syncState: "error",
              error: e instanceof Error ? e.message : "Sync failed",
            });
        } finally {
          if (abort.current === controller) abort.current = null;
        }
      });
    },
    [userId],
  );
  const triggerSync = useCallback(() => sync(false), [sync]);
  const pullFromRemote = useCallback(() => sync(true), [sync]);
  return {
    ...store,
    hasConflicts: !!store.conflicts.length,
    isSyncing: store.syncState === "syncing",
    triggerSync,
    pullFromRemote,
  };
}
