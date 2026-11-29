------------------------- MODULE OfflineSyncEngine -------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS
  MaxRev,               \* Maximum local/remote revision bound for finite model checking
  MaxRetries,           \* Maximum retries before poison quarantine (mirrors SYNC_RETRY_POLICY.maxRetries)
  BugAllowOverlap,      \* TRUE injects missing single-flight lock bug
  BugSilentOverwrite,   \* TRUE injects pull silently overwriting unpushed local edits
  BugUnboundedRetry,    \* TRUE injects unbounded retry loop (missing quarantine)
  BugNonIdempotentPush  \* TRUE injects duplicate entity creation on retry push

VARIABLES
  syncLocks,            \* Number of concurrent active sync runs (must stay <= 1)
  engineState,          \* "idle" | "pushing" | "pulling" | "resolving"
  localVal,             \* Current local entity revision
  remoteVal,            \* Current remote entity revision
  syncedVal,            \* Last mutually synced revision watermark
  lastUnpushedLocalRev, \* 0 if local has no unpushed edit, else revision of unpushed local edit
  queueStatus,          \* "empty" | "pending" | "syncing" | "failed"
  dirtyWhileSyncing,    \* TRUE when a concurrent LocalEdit occurred while queueStatus = "syncing"
  pushedRev,            \* Revision claimed by current push batch
  retryCount,           \* Consecutive failures for current queued item
  conflictOpen,         \* TRUE when pull detected divergence with unpushed local edit
  remoteEntityCount     \* Number of server entities created for this localId (must stay <= 1)

vars == <<
  syncLocks, engineState, localVal, remoteVal, syncedVal,
  lastUnpushedLocalRev, queueStatus, dirtyWhileSyncing, pushedRev,
  retryCount, conflictOpen, remoteEntityCount
>>

EngineStates == {"idle", "pushing", "pulling", "resolving"}
QueueStatuses == {"empty", "pending", "syncing", "failed"}

TypeOK ==
  /\ syncLocks \in 0..2
  /\ engineState \in EngineStates
  /\ localVal \in 0..MaxRev
  /\ remoteVal \in 0..MaxRev
  /\ syncedVal \in 0..MaxRev
  /\ lastUnpushedLocalRev \in 0..MaxRev
  /\ queueStatus \in QueueStatuses
  /\ dirtyWhileSyncing \in BOOLEAN
  /\ pushedRev \in 0..MaxRev
  /\ retryCount \in 0..(MaxRetries + 1)
  /\ conflictOpen \in BOOLEAN
  /\ remoteEntityCount \in 0..2

Init ==
  /\ syncLocks = 0
  /\ engineState = "idle"
  /\ localVal = 0
  /\ remoteVal = 0
  /\ syncedVal = 0
  /\ lastUnpushedLocalRev = 0
  /\ queueStatus = "empty"
  /\ dirtyWhileSyncing = FALSE
  /\ pushedRev = 0
  /\ retryCount = 0
  /\ conflictOpen = FALSE
  /\ remoteEntityCount = 0

\* User performs a local edit (works offline or while a previous push is in flight).
\* When queueStatus = "syncing", preserves "syncing" and marks dirtyWhileSyncing = TRUE
\* so the in-flight push completes cleanly and re-queues the newer edit as "pending".
LocalEdit ==
  /\ localVal < MaxRev
  /\ ~conflictOpen
  /\ localVal' = localVal + 1
  /\ lastUnpushedLocalRev' = localVal + 1
  /\ IF queueStatus = "syncing"
       THEN /\ queueStatus' = "syncing"
            /\ dirtyWhileSyncing' = TRUE
       ELSE /\ queueStatus' = "pending"
            /\ dirtyWhileSyncing' = FALSE
  /\ retryCount' = 0
  /\ UNCHANGED <<syncLocks, engineState, remoteVal, syncedVal, pushedRev, conflictOpen, remoteEntityCount>>

\* Another device updates the remote server copy
RemoteEdit ==
  /\ remoteVal < MaxRev
  /\ remoteVal' = remoteVal + 1
  /\ remoteEntityCount' = IF remoteEntityCount = 0 THEN 1 ELSE remoteEntityCount
  /\ UNCHANGED <<syncLocks, engineState, localVal, syncedVal, lastUnpushedLocalRev, queueStatus, dirtyWhileSyncing, pushedRev, retryCount, conflictOpen>>

\* Start a push run: Fixed enforces single-flight syncLocks = 0; BugAllowOverlap omits the lock check
StartPush ==
  /\ IF BugAllowOverlap THEN syncLocks < 2 ELSE syncLocks = 0
  /\ queueStatus = "pending"
  /\ retryCount < MaxRetries
  /\ ~conflictOpen
  /\ syncLocks' = syncLocks + 1
  /\ engineState' = "pushing"
  /\ queueStatus' = "syncing"
  /\ dirtyWhileSyncing' = FALSE
  /\ pushedRev' = localVal
  /\ UNCHANGED <<localVal, remoteVal, syncedVal, lastUnpushedLocalRev, retryCount, conflictOpen, remoteEntityCount>>

\* Server accepts the pushed change (idempotent create/update; preserves newer concurrent local edits)
PushSucceeds ==
  /\ syncLocks > 0
  /\ engineState = "pushing"
  /\ queueStatus = "syncing"
  /\ syncLocks' = syncLocks - 1
  /\ engineState' = IF syncLocks = 1 THEN "idle" ELSE "pushing"
  /\ remoteVal' = IF pushedRev > remoteVal THEN pushedRev ELSE remoteVal
  /\ syncedVal' = IF pushedRev > syncedVal THEN pushedRev ELSE syncedVal
  /\ remoteEntityCount' =
       IF remoteEntityCount = 0 THEN 1
       ELSE IF BugNonIdempotentPush /\ retryCount > 0 THEN 2
       ELSE remoteEntityCount
  /\ IF pushedRev = localVal /\ ~dirtyWhileSyncing
       THEN /\ queueStatus' = "empty"
            /\ lastUnpushedLocalRev' = 0
            /\ retryCount' = 0
       ELSE /\ queueStatus' = "pending"
            /\ lastUnpushedLocalRev' = lastUnpushedLocalRev
            /\ retryCount' = 0
  /\ dirtyWhileSyncing' = FALSE
  /\ pushedRev' = 0
  /\ UNCHANGED <<localVal, conflictOpen>>

\* Network or transient server failure during push; quarantines at MaxRetries unless BugUnboundedRetry
PushFails ==
  /\ syncLocks > 0
  /\ engineState = "pushing"
  /\ queueStatus = "syncing"
  /\ retryCount <= MaxRetries
  /\ syncLocks' = syncLocks - 1
  /\ engineState' = IF syncLocks = 1 THEN "idle" ELSE "pushing"
  /\ IF dirtyWhileSyncing
       THEN /\ retryCount' = 0
            /\ queueStatus' = "pending"
       ELSE LET nextRetry == retryCount + 1
            IN /\ retryCount' = nextRetry
               /\ queueStatus' =
                    IF ~BugUnboundedRetry /\ nextRetry >= MaxRetries
                      THEN "failed"
                      ELSE "pending"
  \* A server-side partial write before timeout can create the entity remotely even when client sees error
  /\ remoteEntityCount' = IF remoteEntityCount = 0 THEN 1 ELSE remoteEntityCount
  /\ dirtyWhileSyncing' = FALSE
  /\ pushedRev' = 0
  /\ UNCHANGED <<localVal, remoteVal, syncedVal, lastUnpushedLocalRev, conflictOpen>>

\* Browser tab reloads or crashes while a push is in flight: persisted queue stays "syncing"
ClientReloadInSyncing ==
  /\ syncLocks = 1
  /\ engineState = "pushing"
  /\ queueStatus = "syncing"
  /\ syncLocks' = 0
  /\ engineState' = "idle"
  /\ pushedRev' = 0
  /\ dirtyWhileSyncing' = FALSE
  /\ UNCHANGED <<localVal, remoteVal, syncedVal, lastUnpushedLocalRev, queueStatus, retryCount, conflictOpen, remoteEntityCount>>

\* Startup recovery (recoverStuckSyncingItems): transitions orphaned "syncing" item back to "pending"
RecoverStuckSyncing ==
  /\ syncLocks = 0
  /\ engineState = "idle"
  /\ queueStatus = "syncing"
  /\ queueStatus' = "pending"
  /\ dirtyWhileSyncing' = FALSE
  /\ UNCHANGED <<syncLocks, engineState, localVal, remoteVal, syncedVal, lastUnpushedLocalRev, pushedRev, retryCount, conflictOpen, remoteEntityCount>>

\* Start a pull run: Fixed enforces single-flight syncLocks = 0; BugAllowOverlap omits the lock check
StartPull ==
  /\ IF BugAllowOverlap THEN syncLocks < 2 ELSE syncLocks = 0
  /\ ~conflictOpen
  /\ remoteVal > syncedVal
  /\ syncLocks' = syncLocks + 1
  /\ engineState' = "pulling"
  /\ UNCHANGED <<localVal, remoteVal, syncedVal, lastUnpushedLocalRev, queueStatus, dirtyWhileSyncing, pushedRev, retryCount, conflictOpen, remoteEntityCount>>

\* Pull succeeds cleanly when there are no unpushed local edits
FinishPullClean ==
  /\ syncLocks > 0
  /\ engineState = "pulling"
  /\ lastUnpushedLocalRev = 0
  /\ syncLocks' = syncLocks - 1
  /\ engineState' = IF syncLocks = 1 THEN "idle" ELSE "pulling"
  /\ localVal' = remoteVal
  /\ syncedVal' = remoteVal
  /\ UNCHANGED <<remoteVal, lastUnpushedLocalRev, queueStatus, dirtyWhileSyncing, pushedRev, retryCount, conflictOpen, remoteEntityCount>>

\* Pull detects concurrent remote update alongside unpushed local edit
FinishPullConflict ==
  /\ syncLocks > 0
  /\ engineState = "pulling"
  /\ lastUnpushedLocalRev > 0
  /\ remoteVal > syncedVal
  /\ syncLocks' = syncLocks - 1
  /\ IF BugSilentOverwrite
       THEN \* BUG: silently overwrites localVal with remoteVal without opening conflict
            /\ engineState' = IF syncLocks = 1 THEN "idle" ELSE "pulling"
            /\ localVal' = remoteVal
            /\ syncedVal' = remoteVal
            /\ conflictOpen' = FALSE
       ELSE \* FIXED: preserve unpushed local edit and transition to explicit conflict resolution
            /\ engineState' = "resolving"
            /\ localVal' = localVal
            /\ syncedVal' = syncedVal
            /\ conflictOpen' = TRUE
  /\ UNCHANGED <<remoteVal, lastUnpushedLocalRev, queueStatus, dirtyWhileSyncing, pushedRev, retryCount, remoteEntityCount>>

\* User resolves conflict by keeping local version (re-queued for push)
ResolveConflictLocal ==
  /\ engineState = "resolving"
  /\ conflictOpen
  /\ conflictOpen' = FALSE
  /\ engineState' = "idle"
  /\ queueStatus' = "pending"
  /\ dirtyWhileSyncing' = FALSE
  /\ retryCount' = 0
  /\ syncedVal' = remoteVal
  /\ UNCHANGED <<syncLocks, localVal, remoteVal, lastUnpushedLocalRev, pushedRev, remoteEntityCount>>

\* User resolves conflict by accepting remote version (explicitly clears unpushed edit)
ResolveConflictRemote ==
  /\ engineState = "resolving"
  /\ conflictOpen
  /\ conflictOpen' = FALSE
  /\ engineState' = "idle"
  /\ localVal' = remoteVal
  /\ syncedVal' = remoteVal
  /\ lastUnpushedLocalRev' = 0
  /\ queueStatus' = "empty"
  /\ dirtyWhileSyncing' = FALSE
  /\ retryCount' = 0
  /\ UNCHANGED <<syncLocks, remoteVal, pushedRev, remoteEntityCount>>

\* User explicitly dismisses a quarantined poison item
ClearQuarantinedItem ==
  /\ queueStatus = "failed"
  /\ syncLocks = 0
  /\ ~conflictOpen
  /\ queueStatus' = "empty"
  /\ dirtyWhileSyncing' = FALSE
  /\ lastUnpushedLocalRev' = 0
  /\ retryCount' = 0
  /\ UNCHANGED <<syncLocks, engineState, localVal, remoteVal, syncedVal, pushedRev, conflictOpen, remoteEntityCount>>

\* Clean bounded-model quiescent terminal state (enabled ONLY when completely synced & idle)
QuiescentIdle ==
  /\ syncLocks = 0
  /\ engineState = "idle"
  /\ queueStatus = "empty"
  /\ ~conflictOpen
  /\ localVal = MaxRev
  /\ remoteVal = MaxRev
  /\ syncedVal = MaxRev
  /\ UNCHANGED vars

Next ==
  \/ LocalEdit
  \/ RemoteEdit
  \/ StartPush
  \/ PushSucceeds
  \/ PushFails
  \/ ClientReloadInSyncing
  \/ RecoverStuckSyncing
  \/ StartPull
  \/ FinishPullClean
  \/ FinishPullConflict
  \/ ResolveConflictLocal
  \/ ResolveConflictRemote
  \/ ClearQuarantinedItem
  \/ QuiescentIdle

Spec == Init /\ [][Next]_vars

\* ============================================================================
\* Safety Invariants
\* ============================================================================

\* 1. Single-flight sync mutual exclusion: at most one push or pull in flight
SingleFlightMutualExclusion == syncLocks <= 1

\* 2. No silent overwrite of unpushed local edits during pull without conflict resolution
UnpushedLocalNeverSilentlyLost ==
  lastUnpushedLocalRev > 0 => (localVal = lastUnpushedLocalRev \/ conflictOpen)

\* 3. Bounded retry count & poison quarantine (never loops infinitely on failing items)
BoundedRetryQuarantine ==
  /\ retryCount <= MaxRetries
  /\ (retryCount = MaxRetries => queueStatus # "pending")

\* 4. Idempotent re-push: retrying a push never duplicates the remote entity
IdempotentRemoteEntity == remoteEntityCount <= 1

\* 5. Watermark never exceeds observed remote revisions
WatermarkMonotonicBound == syncedVal <= remoteVal

=============================================================================
