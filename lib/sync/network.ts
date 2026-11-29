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

export function runSharedSyncFlight(work: () => Promise<void>): Promise<void> {
  if (sharedSyncFlight) {
    return sharedSyncFlight;
  }
  const flight = work().finally(() => {
    if (sharedSyncFlight === flight) {
      sharedSyncFlight = null;
    }
  });
  sharedSyncFlight = flight;
  return flight;
}
