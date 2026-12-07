--------------------- MODULE ComparisonStreamLifecycle ---------------------
EXTENDS Naturals, FiniteSets

CONSTANTS
  Models,               \* Finite set of model column IDs, e.g. {"m1", "m2"}
  MaxGen,               \* Maximum monotonic comparison generation
  MaxChunks,            \* Maximum chunks per model column
  BugSkipGenFence,      \* TRUE injects missing monotonic generation fence (stale chunk corruption)
  BugIncompleteAbort,   \* TRUE injects incomplete abort leaving a column stuck in "streaming"
  BugAllowPartialMerge  \* TRUE injects committing a merge from non-completed/errored columns

VARIABLES
  activeGen,            \* Monotonic stream generation counter (0..MaxGen)
  abortedGen,           \* Latest generation explicitly aborted by the user (0..MaxGen)
  colState,             \* [Models -> {"idle", "streaming", "completed", "aborted", "failed"}]
  colGen,               \* [Models -> 0..MaxGen] active generation bound to each column
  colChunks,            \* [Models -> 0..MaxChunks] accumulated chunk count in each column
  colSourceGens,        \* [Models -> SUBSET (1..MaxGen)] set of worker generations that wrote to column
  inFlight,             \* Set of active/un-drained worker tuples <<model, gen>>
  selectedModels,       \* SUBSET Models cherry-picked for merge
  mergedCommitted,      \* TRUE once user committed cherry-picked merge
  mergedFromStates      \* [Models -> {"none", "idle", "streaming", "completed", "aborted", "failed"}]

vars == <<
  activeGen, abortedGen, colState, colGen, colChunks,
  colSourceGens, inFlight, selectedModels, mergedCommitted, mergedFromStates
>>

ColStates == {"idle", "streaming", "completed", "aborted", "failed"}
MergedStates == ColStates \union {"none"}
GenRange == 1..MaxGen

TypeOK ==
  /\ activeGen \in 0..MaxGen
  /\ abortedGen \in 0..MaxGen
  /\ colState \in [Models -> ColStates]
  /\ colGen \in [Models -> 0..MaxGen]
  /\ colChunks \in [Models -> 0..MaxChunks]
  /\ colSourceGens \in [Models -> SUBSET GenRange]
  /\ inFlight \subseteq (Models \X GenRange)
  /\ selectedModels \subseteq Models
  /\ mergedCommitted \in BOOLEAN
  /\ mergedFromStates \in [Models -> MergedStates]

Init ==
  /\ activeGen = 0
  /\ abortedGen = 0
  /\ colState = [m \in Models |-> "idle"]
  /\ colGen = [m \in Models |-> 0]
  /\ colChunks = [m \in Models |-> 0]
  /\ colSourceGens = [m \in Models |-> {}]
  /\ inFlight = {}
  /\ selectedModels = {}
  /\ mergedCommitted = FALSE
  /\ mergedFromStates = [m \in Models |-> "none"]

\* User starts (or re-runs / supersedes) a parallel comparison across all models.
\* Existing un-drained network workers from prior generation remain in `inFlight`
\* to model asynchronous late-arriving HTTP chunks!
StartComparisonRun ==
  /\ activeGen < MaxGen
  /\ LET nextGen == activeGen + 1
     IN /\ activeGen' = nextGen
        /\ colState' = [m \in Models |-> "streaming"]
        /\ colGen' = [m \in Models |-> nextGen]
        /\ colChunks' = [m \in Models |-> 0]
        /\ colSourceGens' = [m \in Models |-> {}]
        /\ inFlight' = inFlight \union {<<m, nextGen>> : m \in Models}
        /\ selectedModels' = {}
        /\ mergedCommitted' = FALSE
        /\ mergedFromStates' = [m \in Models |-> "none"]
  /\ UNCHANGED abortedGen

\* A worker delivers an SSE chunk for <<m, wGen>>.
\* Fixed enforces monotonic generation fence (wGen = activeGen /\ colGen[m] = wGen /\ colState[m] = "streaming").
\* Stale chunks are safely discarded and their worker retired.
DeliverChunk(m, wGen) ==
  /\ <<m, wGen>> \in inFlight
  /\ IF wGen = activeGen /\ colGen[m] = wGen /\ colState[m] = "streaming" /\ colChunks[m] < MaxChunks
       THEN /\ colChunks' = [colChunks EXCEPT ![m] = @ + 1]
            /\ colSourceGens' = [colSourceGens EXCEPT ![m] = @ \union {wGen}]
            /\ UNCHANGED <<inFlight, colState>>
     ELSE IF BugSkipGenFence /\ wGen # activeGen /\ colGen[m] > 0 /\ colChunks[m] < MaxChunks
       THEN \* BUG: stale chunk from superseded/aborted worker writes into current column!
            /\ colChunks' = [colChunks EXCEPT ![m] = @ + 1]
            /\ colSourceGens' = [colSourceGens EXCEPT ![m] = @ \union {wGen}]
            /\ inFlight' = inFlight \ {<<m, wGen>>}
            /\ UNCHANGED colState
     ELSE \* Fence drops stale/aborted/capped worker cleanly
          /\ inFlight' = inFlight \ {<<m, wGen>>}
          /\ UNCHANGED <<colChunks, colSourceGens, colState>>
  /\ UNCHANGED <<activeGen, abortedGen, colGen, selectedModels, mergedCommitted, mergedFromStates>>

\* Worker finishes stream normally after emitting at least one chunk
CompleteStream(m, wGen) ==
  /\ <<m, wGen>> \in inFlight
  /\ wGen = activeGen
  /\ colGen[m] = wGen
  /\ colState[m] = "streaming"
  /\ colChunks[m] > 0
  /\ colState' = [colState EXCEPT ![m] = "completed"]
  /\ inFlight' = inFlight \ {<<m, wGen>>}
  /\ UNCHANGED <<activeGen, abortedGen, colGen, colChunks, colSourceGens, selectedModels, mergedCommitted, mergedFromStates>>

\* Worker encounters upstream LLM error
FailStream(m, wGen) ==
  /\ <<m, wGen>> \in inFlight
  /\ wGen = activeGen
  /\ colGen[m] = wGen
  /\ colState[m] = "streaming"
  /\ colState' = [colState EXCEPT ![m] = "failed"]
  /\ inFlight' = inFlight \ {<<m, wGen>>}
  /\ UNCHANGED <<activeGen, abortedGen, colGen, colChunks, colSourceGens, selectedModels, mergedCommitted, mergedFromStates>>

\* User clicks Stop All / unmounts component: aborts active generation.
\* Fixed transitions EVERY streaming column to "aborted" while keeping workers in `inFlight`
\* so DeliverChunk explicitly exercises post-abort late chunk rejection and worker retirement.
\* BugIncompleteAbort only aborts one chosen model, leaving another stuck in "streaming".
AbortAll ==
  /\ activeGen > 0
  /\ abortedGen < activeGen
  /\ \E m \in Models : colState[m] = "streaming"
  /\ abortedGen' = activeGen
  /\ IF BugIncompleteAbort
       THEN \E victim \in Models :
              /\ colState[victim] = "streaming"
              /\ colState' = [colState EXCEPT ![victim] = "aborted"]
              /\ UNCHANGED inFlight
       ELSE /\ colState' = [m \in Models |->
                IF colState[m] = "streaming" THEN "aborted" ELSE colState[m]]
            /\ UNCHANGED inFlight
  /\ UNCHANGED <<activeGen, colGen, colChunks, colSourceGens, selectedModels, mergedCommitted, mergedFromStates>>

\* User cherry-picks a section from a model column
SelectSection(m) ==
  /\ activeGen > 0
  /\ m \notin selectedModels
  /\ IF BugAllowPartialMerge
       THEN colState[m] \in {"streaming", "completed", "aborted", "failed"}
       ELSE colState[m] = "completed" /\ colChunks[m] > 0
  /\ selectedModels' = selectedModels \union {m}
  /\ UNCHANGED <<activeGen, abortedGen, colState, colGen, colChunks, colSourceGens, inFlight, mergedCommitted, mergedFromStates>>

\* User commits cherry-picked sections into final merged document
CommitMerge ==
  /\ selectedModels # {}
  /\ ~mergedCommitted
  /\ IF BugAllowPartialMerge
       THEN TRUE
       ELSE \A m \in selectedModels : colState[m] = "completed" /\ colChunks[m] > 0
  /\ mergedCommitted' = TRUE
  /\ mergedFromStates' = [m \in Models |->
       IF m \in selectedModels THEN colState[m] ELSE "none"]
  /\ UNCHANGED <<activeGen, abortedGen, colState, colGen, colChunks, colSourceGens, inFlight, selectedModels>>

\* Clean bounded-model quiescent terminal state (enabled ONLY when all workers drained & non-streaming)
QuiescentDone ==
  /\ activeGen = MaxGen
  /\ inFlight = {}
  /\ \A m \in Models : colState[m] # "streaming"
  /\ (mergedCommitted \/ ~\E m \in Models : colState[m] = "completed")
  /\ UNCHANGED vars

Next ==
  \/ StartComparisonRun
  \/ \E m \in Models, g \in GenRange : DeliverChunk(m, g)
  \/ \E m \in Models, g \in GenRange : CompleteStream(m, g)
  \/ \E m \in Models, g \in GenRange : FailStream(m, g)
  \/ AbortAll
  \/ \E m \in Models : SelectSection(m)
  \/ CommitMerge
  \/ QuiescentDone

Spec == Init /\ [][Next]_vars

\* ============================================================================
\* Safety Invariants
\* ============================================================================

\* 1. Monotonic generation fencing: every chunk ever written into column m came
\*    exclusively from column m's current generation (never a superseded/stale stream).
NoStaleChunkContamination ==
  \A m \in Models : \A g \in colSourceGens[m] : g = colGen[m]

\* 2. Clean terminal cleanup on abort: once activeGen is aborted, no column remains streaming.
AbortReachesCleanTerminal ==
  (activeGen > 0 /\ abortedGen = activeGen) =>
    \A m \in Models : colState[m] # "streaming"

\* 3. Merge soundness: a committed cherry-pick merge contains at least one section
\*    and EVERY source column used in the merge was in the non-corrupt "completed" state.
MergeRequiresCompletedColumns ==
  mergedCommitted =>
    /\ \E m \in Models : mergedFromStates[m] # "none"
    /\ \A m \in Models : mergedFromStates[m] \in {"none", "completed"}

=============================================================================
