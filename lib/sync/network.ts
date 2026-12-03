// Network & single-flight sync lock utilities - kept separate to avoid Supabase import chain

let sharedSyncFlight: Promise<void> | null = null;

// Check if we should attempt push (online check)
export function canPush(): boolean {
  if (typeof navigator === "undefined" || typeof navigator.onLine !== "boolean") {
    return true;
  }
  return navigator.onLine;
}

// Check if we're in a browser environment
export function isBrowser(): boolean {
  return typeof window !== "undefined";
}

// Shared single-flight mutual exclusion lock across SyncEngine and useSync hook
export function getActiveSyncFlight(): Promise<void> | null {
  return sharedSyncFlight;
}

/**
 * Execute `work` under a shared single-flight mutual exclusion lock.
 * Registers `sharedSyncFlight` BEFORE invoking `work()` so synchronous callbacks
 * or pre-await re-entry cannot start a second overlapping flight, and converts
 * synchronous throws from `work()` into rejected Promises while releasing the lock.
 */
export function runSharedSyncFlight(work: () => Promise<void>): Promise<void> {
  if (sharedSyncFlight) {
    return sharedSyncFlight;
  }

  let resolveFlight!: () => void;
  let rejectFlight!: (error: unknown) => void;
  const flight = new Promise<void>((resolve, reject) => {
    resolveFlight = resolve;
    rejectFlight = reject;
  });

  // Register BEFORE invoking work() so any synchronous re-entrancy observes the active lock
  sharedSyncFlight = flight;

  let workPromise: Promise<void>;
  try {
    workPromise = Promise.resolve(work());
  } catch (syncError) {
    if (sharedSyncFlight === flight) {
      sharedSyncFlight = null;
    }
    rejectFlight(syncError);
    return flight;
  }

  workPromise.then(
    () => {
      if (sharedSyncFlight === flight) {
        sharedSyncFlight = null;
      }
      resolveFlight();
    },
    (error) => {
      if (sharedSyncFlight === flight) {
        sharedSyncFlight = null;
      }
      rejectFlight(error);
    }
  );

  return flight;
}
