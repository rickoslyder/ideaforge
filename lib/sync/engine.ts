import {
  claimPendingChanges,
  getPendingCount,
  reconcilePushResults,
  recoverStuckSyncingItems,
  releaseClaimedChanges,
  type PushOutcomeItem,
} from "./queue";
import { canPush, getActiveSyncFlight, runSharedSyncFlight } from "./network";
import {
  SYNC_ENGINE_TO_UI_STATE,
  canTransitionSyncEngine,
  type SyncEngineState,
} from "@/lib/state/sync-machine";
import type { SyncState } from "@/stores/sync-store";

export interface SyncEngineConfig {
  autoSyncInterval: number; // ms
  onSyncStateChange: (state: SyncState) => void;
  onPendingCountChange: (count: number) => void;
  onError: (error: string) => void;
  onSyncComplete: (timestamp: string) => void;
}

export class SyncEngine {
  private config: SyncEngineConfig;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private isRunning = false;
  private stopped = false;
  private engineState: SyncEngineState = "idle";
  private inFlightSync: Promise<void> | null = null;
  private startingOwnFlight = false;
  private attachedExternalFlight: Promise<void> | null = null;
  private rerunRequested = false;
  private activeAbortController: AbortController | null = null;

  constructor(config: SyncEngineConfig) {
    this.config = config;
  }

  getState(): SyncEngineState {
    return this.engineState;
  }

  /**
   * Enforce canonical Layer-1 SYNC_ENGINE_TRANSITIONS graph.
   * Rejects forbidden transitions (e.g. offline -> error or self-loops) without mutating state.
   */
  transitionState(next: SyncEngineState): boolean {
    if (this.engineState === next) return false;
    if (!canTransitionSyncEngine(this.engineState, next)) {
      return false;
    }
    this.engineState = next;
    this.config.onSyncStateChange(SYNC_ENGINE_TO_UI_STATE[this.engineState]);
    return true;
  }

  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.stopped = false;

    // Recover any items left stuck in "syncing" from a previous tab reload/crash
    if (!getActiveSyncFlight()) {
      recoverStuckSyncingItems();
      this.config.onPendingCountChange(getPendingCount());
    }

    // Initial sync
    void this.sync();

    // Set up interval
    this.intervalId = setInterval(() => {
      void this.sync();
    }, this.config.autoSyncInterval);

    // Listen for online/offline events
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.handleOnline);
      window.addEventListener("offline", this.handleOffline);
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", this.handleVisibilityChange);
      }
    }
  }

  stop(): void {
    this.isRunning = false;
    this.stopped = true;
    this.rerunRequested = false;

    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }

    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }

    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.handleOnline);
      window.removeEventListener("offline", this.handleOffline);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", this.handleVisibilityChange);
      }
    }
  }

  private handleOnline = (): void => {
    this.transitionState("idle");
    void this.sync();
  };

  private handleOffline = (): void => {
    this.transitionState("offline");
  };

  private handleVisibilityChange = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "visible" && canPush()) {
      void this.sync();
    }
  };

  private consumePendingRerun(): void {
    if (!this.rerunRequested) return;
    this.rerunRequested = false;
    if (!this.stopped && canPush()) {
      void this.sync();
    }
  }

  /**
   * Single-flight serialized sync execution shared with useSync.
   * Overlapping calls wait on the active run and trigger at most one follow-up pass,
   * including when coalescing behind an external flight owned by useSync.
   */
  sync(): Promise<void> {
    const existingFlight = this.inFlightSync ?? getActiveSyncFlight();
    if (existingFlight) {
      this.rerunRequested = true;
      if (
        !this.inFlightSync &&
        !this.startingOwnFlight &&
        this.attachedExternalFlight !== existingFlight
      ) {
        this.attachedExternalFlight = existingFlight;
        const onExternalSettled = () => {
          if (this.attachedExternalFlight === existingFlight) {
            this.attachedExternalFlight = null;
          }
          this.consumePendingRerun();
        };
        void existingFlight.then(onExternalSettled, onExternalSettled);
      }
      return existingFlight;
    }

    this.startingOwnFlight = true;
    let run: Promise<void>;
    try {
      run = runSharedSyncFlight(() => this.executeSingleFlight()).finally(() => {
        if (this.inFlightSync === run) {
          this.inFlightSync = null;
        }
        this.consumePendingRerun();
      });
      this.inFlightSync = run;
    } finally {
      this.startingOwnFlight = false;
    }

    return run;
  }

  private async executeSingleFlight(): Promise<void> {
    if (!canPush()) {
      this.transitionState("offline");
      return;
    }

    // Exclusively holding single-flight lock: recover any orphaned "syncing" items from reloads
    recoverStuckSyncingItems();

    const { changes, claimedRevisions } = claimPendingChanges();
    this.config.onPendingCountChange(getPendingCount());

    if (changes.length === 0) {
      this.transitionState("idle");
      return;
    }

    this.transitionState("pushing");
    const controller = new AbortController();
    this.activeAbortController = controller;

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

      const outcomeItems = Array.isArray(result.results) ? result.results : [];
      reconcilePushResults(outcomeItems, claimedRevisions);
      this.config.onPendingCountChange(getPendingCount());

      if ((result.failed ?? 0) > 0) {
        this.config.onError(`${result.failed} changes failed to sync`);
        this.transitionState("error");
      } else {
        const timestamp = new Date().toISOString();
        this.config.onSyncComplete(timestamp);
        this.transitionState("idle");
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        releaseClaimedChanges(claimedRevisions);
        this.config.onPendingCountChange(getPendingCount());
        this.transitionState("idle");
        return;
      }

      releaseClaimedChanges(
        claimedRevisions,
        error instanceof Error ? error.message : "Sync failed"
      );
      this.config.onPendingCountChange(getPendingCount());
      const message = error instanceof Error ? error.message : "Sync failed";
      this.config.onError(message);
      this.transitionState("error");
    } finally {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    }
  }

  // Force immediate sync (serialized via single-flight lock)
  forceSync(): Promise<void> {
    return this.sync();
  }

  // Update pending count (call after local changes)
  updatePendingCount(): void {
    this.config.onPendingCountChange(getPendingCount());
  }
}

// Singleton instance
let engineInstance: SyncEngine | null = null;

export function getSyncEngine(config?: SyncEngineConfig): SyncEngine | null {
  if (typeof window === "undefined") return null;

  if (!engineInstance && config) {
    engineInstance = new SyncEngine(config);
  }

  return engineInstance;
}

export function destroySyncEngine(): void {
  if (engineInstance) {
    engineInstance.stop();
    engineInstance = null;
  }
}
