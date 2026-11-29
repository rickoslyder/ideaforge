import {
  claimPendingChanges,
  getPendingCount,
  reconcilePushResults,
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
  private engineState: SyncEngineState = "idle";
  private inFlightSync: Promise<void> | null = null;
  private rerunRequested = false;
  private activeAbortController: AbortController | null = null;

  constructor(config: SyncEngineConfig) {
    this.config = config;
  }

  getState(): SyncEngineState {
    return this.engineState;
  }

  private transitionState(next: SyncEngineState): void {
    if (this.engineState === next) return;
    if (canTransitionSyncEngine(this.engineState, next)) {
      this.engineState = next;
    } else {
      // Recover safely via idle -> next if external state jumped
      this.engineState = next;
    }
    this.config.onSyncStateChange(SYNC_ENGINE_TO_UI_STATE[this.engineState]);
  }

  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;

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

  /**
   * Single-flight serialized sync execution shared with useSync.
   * Overlapping calls wait on the active run and trigger at most one follow-up pass.
   */
  sync(): Promise<void> {
    const existingFlight = this.inFlightSync ?? getActiveSyncFlight();
    if (existingFlight) {
      this.rerunRequested = true;
      return existingFlight;
    }

    const run = runSharedSyncFlight(() => this.executeSingleFlight()).finally(() => {
      if (this.inFlightSync === run) {
        this.inFlightSync = null;
      }
      if (this.rerunRequested && this.isRunning && canPush()) {
        this.rerunRequested = false;
        void this.sync();
      }
    });

    this.inFlightSync = run;
    return run;
  }

  private async executeSingleFlight(): Promise<void> {
    if (!canPush()) {
      this.transitionState("offline");
      return;
    }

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
