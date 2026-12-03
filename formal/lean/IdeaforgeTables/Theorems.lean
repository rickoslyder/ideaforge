import IdeaforgeTables.Generated

namespace IdeaforgeTables

-- ============================================================================
-- Constructor-List Completeness Proofs (every enum constructor is covered)
-- ============================================================================

theorem allSyncEngineStates_complete : ∀ s : SyncEngineState, s ∈ allSyncEngineStates := by
  intro s; cases s <;> decide

theorem allSyncUiStates_complete : ∀ s : SyncUiState, s ∈ allSyncUiStates := by
  intro s; cases s <;> decide

theorem allQueueItemStates_complete : ∀ s : QueueItemState, s ∈ allQueueItemStates := by
  intro s; cases s <;> decide

theorem allSyncOperations_complete : ∀ op : SyncOperation, op ∈ allSyncOperations := by
  intro op; cases op <;> decide

theorem allCoalescedOperations_complete : ∀ op : CoalescedOperation, op ∈ allCoalescedOperations := by
  intro op; cases op <;> decide

theorem allConflictStrategies_complete : ∀ s : ConflictStrategy, s ∈ allConflictStrategies := by
  intro s; cases s <;> decide

theorem allConflictOutcomes_complete : ∀ o : ConflictOutcome, o ∈ allConflictOutcomes := by
  intro o; cases o <;> decide

theorem allTimestampRelations_complete : ∀ r : TimestampRelation, r ∈ allTimestampRelations := by
  intro r; cases r <;> decide

theorem allProjectPhases_complete : ∀ p : ProjectPhase, p ∈ allProjectPhases := by
  intro p; cases p <;> decide

theorem allStreamStates_complete : ∀ s : StreamState, s ∈ allStreamStates := by
  intro s; cases s <;> decide

theorem allOutboundUrlSchemes_complete : ∀ s : OutboundUrlScheme, s ∈ allOutboundUrlSchemes := by
  intro s; cases s <;> decide

theorem allExtractionFileKinds_complete : ∀ k : ExtractionFileKind, k ∈ allExtractionFileKinds := by
  intro k; cases k <;> decide

theorem allApiErrorCodes_complete : ∀ c : ApiErrorCode, c ∈ allApiErrorCodes := by
  intro c; cases c <;> decide

-- ============================================================================
-- Sync Engine & Offline Queue Behavioral Safety Theorems
-- ============================================================================

theorem sync_engine_no_self_loop : ∀ s : SyncEngineState, syncEngineCanTransition s s = false := by
  intro s; cases s <;> decide

theorem sync_engine_every_non_idle_recovers_to_idle :
    ∀ s : SyncEngineState, s ≠ .idle → syncEngineCanTransition s .idle = true := by
  intro s h; cases s <;> first | exact absurd rfl h | decide

theorem sync_engine_pushing_cannot_jump_to_resolving :
    syncEngineCanTransition .pushing .resolving = false := by
  decide

theorem sync_engine_offline_cannot_directly_error_or_resolve :
    syncEngineCanTransition .offline .error = false ∧
    syncEngineCanTransition .offline .resolving = false := by
  decide

theorem sync_engine_active_io_maps_to_syncing_ui :
    ∀ s : SyncEngineState, (s = .pushing ∨ s = .pulling) → syncEngineToUi s = .syncing := by
  intro s h
  cases h with
  | inl hp => subst hp; decide
  | inr hl => subst hl; decide

theorem queue_terminal_states_absorbing :
    ∀ s t : QueueItemState, (s = .synced ∨ s = .failed) → queueItemCanTransition s t = false := by
  intro s t h
  cases h with
  | inl hs => subst hs; cases t <;> decide
  | inr hf => subst hf; cases t <;> decide

theorem queue_pending_never_self_loops :
    queueItemCanTransition .pending .pending = false := by
  decide

theorem queue_non_retryable_always_quarantines :
    ∀ n : Nat, nextQueueStateAfterFailure n false = .failed := by
  intro n
  simp [nextQueueStateAfterFailure]

theorem queue_max_retry_bound_always_quarantines :
    ∀ (n : Nat) (retryable : Bool),
      n ≥ syncMaxRetries → nextQueueStateAfterFailure n retryable = .failed := by
  intro n retryable h
  unfold nextQueueStateAfterFailure
  cases retryable <;> simp [h]

theorem sync_retry_policy_well_formed :
    syncMaxRetries ≥ 1 ∧
    syncBaseDelayMs > 0 ∧
    syncBaseDelayMs ≤ syncMaxDelayMs ∧
    syncBackoffFactor ≥ 2 := by
  decide

theorem queue_coalesce_create_delete_drops :
    coalesceQueueOp .create .delete = .drop := by
  decide

theorem queue_coalesce_create_update_stays_create :
    coalesceQueueOp .create .update = .create := by
  decide

theorem queue_coalesce_drop_only_when_create_then_delete :
    ∀ a b : SyncOperation, coalesceQueueOp a b = .drop → a = .create ∧ b = .delete := by
  intro a b h
  cases a <;> cases b <;> simp [coalesceQueueOp] at h ⊢

-- ============================================================================
-- Conflict Resolution Determinism & Safety Theorems
-- ============================================================================

theorem conflict_local_wins_always_local :
    ∀ r : TimestampRelation, resolveConflictOutcome .local_wins r = .local_wins := by
  intro r; cases r <;> decide

theorem conflict_remote_wins_always_remote :
    ∀ r : TimestampRelation, resolveConflictOutcome .remote_wins r = .remote_wins := by
  intro r; cases r <;> decide

theorem conflict_manual_always_manual :
    ∀ r : TimestampRelation, resolveConflictOutcome .manual r = .manual := by
  intro r; cases r <;> decide

theorem conflict_latest_wins_tie_protects_local :
    resolveConflictOutcome .latest_wins .equal = .local_wins := by
  decide

theorem conflict_auto_strategies_never_manual :
    ∀ (s : ConflictStrategy) (r : TimestampRelation),
      s ≠ .manual → resolveConflictOutcome s r ≠ .manual := by
  intro s r hs
  cases s <;> cases r <;> first | exact absurd rfl hs | decide

-- ============================================================================
-- Project Workflow Phases & LLM Streaming Lifecycle Theorems
-- ============================================================================

theorem phase_cannot_skip_spec_from_request :
    projectPhaseCanTransition .request .plan = false := by
  decide

theorem phase_access_preorder_and_antisymmetric :
    (∀ p : ProjectPhase, projectPhaseCanAccess p p = true) ∧
    (∀ a b c : ProjectPhase,
      projectPhaseCanAccess a b = true →
      projectPhaseCanAccess b c = true →
      projectPhaseCanAccess a c = true) ∧
    (∀ a b : ProjectPhase,
      projectPhaseCanAccess a b = true →
      projectPhaseCanAccess b a = true →
      a = b) := by
  refine ⟨?_, ?_, ?_⟩
  · intro p; cases p <;> decide
  · intro a b c hab hbc; cases a <;> cases b <;> cases c <;> simp [projectPhaseCanAccess, phaseOrder] at hab hbc ⊢
  · intro a b hab hba; cases a <;> cases b <;> simp [projectPhaseCanAccess, phaseOrder] at hab hba ⊢

theorem stream_idle_only_transitions_to_streaming :
    ∀ t : StreamState, streamCanTransition .idle t = true → t = .streaming := by
  intro t h; cases t <;> simp [streamCanTransition] at h ⊢

theorem stream_terminal_never_transitions_to_terminal :
    ∀ s t : StreamState,
      streamIsTerminal s = true →
      streamIsTerminal t = true →
      streamCanTransition s t = false := by
  intro s t hs ht
  cases s <;> cases t <;> simp [streamIsTerminal, streamCanTransition] at hs ht ⊢

theorem stream_only_completed_is_merge_eligible :
    ∀ s : StreamState, streamMergeEligible s = true ↔ s = .completed := by
  intro s; cases s <;> decide

-- ============================================================================
-- Security, Outbound URL, File Extraction & API Error Taxonomy Theorems
-- ============================================================================

theorem outbound_default_requires_https :
    outboundSchemeAllowed .http false = false ∧
    outboundSchemeAllowed .https false = true := by
  decide

theorem outbound_default_blocks_ollama_port :
    outboundPortAllowed 11434 false = false ∧
    outboundPortAllowed 443 false = true ∧
    outboundPortAllowed 11434 true = true := by
  decide

theorem outbound_ollama_port_strictly_11434 :
    outboundPortAllowed 80 true = false ∧
    outboundPortAllowed 443 true = false ∧
    outboundPortAllowed 11434 true = true := by
  decide

theorem security_and_archive_bounds_sound :
    outboundMaxRedirects ≥ 1 ∧
    outboundMaxRedirects ≤ 5 ∧
    outboundMaxResponseBytes > 0 ∧
    apiDefaultJsonBytes ≤ apiLlmChatJsonBytes ∧
    apiLlmChatJsonBytes ≤ apiSyncJsonBytes ∧
    apiDefaultJsonBytes ≤ apiFileUploadBytes ∧
    apiWebhookBytes ≤ apiFileUploadBytes ∧
    archiveMaxEntries > 0 ∧
    archiveMaxSingleXmlBytes ≤ archiveMaxUncompressedBytes ∧
    archiveMaxCompressionRatio ≤ 100 := by
  decide

theorem file_kind_limits_positive_and_bounded :
    ∀ k : ExtractionFileKind,
      fileKindMaxBytes k > 0 ∧ fileKindMaxBytes k ≤ apiFileUploadBytes := by
  intro k; cases k <;> decide

theorem api_error_http_status_in_4xx_5xx_range :
    ∀ c : ApiErrorCode, 400 ≤ apiErrorHttpStatus c ∧ apiErrorHttpStatus c < 600 := by
  intro c; cases c <;> decide

theorem api_error_http_status_injective :
    ∀ a b : ApiErrorCode, apiErrorHttpStatus a = apiErrorHttpStatus b → a = b := by
  intro a b h
  cases a <;> cases b <;> simp [apiErrorHttpStatus] at h ⊢

end IdeaforgeTables
