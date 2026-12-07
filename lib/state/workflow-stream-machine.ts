// Canonical pure state machines for project workflow phases and LLM streaming.
// Zero I/O, zero runtime globals. Single source of truth consumed by
// types/phase.ts, stores/comparison-store.ts, hooks/use-chat.ts,
// hooks/use-parallel-chat.ts, lib/utils/merge-sections.ts, and exported to Lean 4.

export const PROJECT_PHASES = ["request", "spec", "plan"] as const;
export type ProjectPhase = (typeof PROJECT_PHASES)[number];

export const PHASE_ORDER: Record<ProjectPhase, number> = {
  request: 0,
  spec: 1,
  plan: 2,
};

export const PHASE_TRANSITIONS: Record<
  ProjectPhase,
  readonly ProjectPhase[]
> = {
  request: ["request", "spec"],
  spec: ["request", "spec", "plan"],
  plan: ["request", "spec", "plan"],
};

export function canTransitionProjectPhase(
  from: ProjectPhase,
  to: ProjectPhase
): boolean {
  return PHASE_TRANSITIONS[from].includes(to);
}

export function canAccessProjectPhase(
  current: ProjectPhase,
  target: ProjectPhase
): boolean {
  return PHASE_ORDER[target] <= PHASE_ORDER[current];
}

export const STREAM_STATES = [
  "idle",
  "streaming",
  "completed",
  "aborted",
  "failed",
] as const;

export type StreamState = (typeof STREAM_STATES)[number];

export const STREAM_TRANSITIONS: Record<StreamState, readonly StreamState[]> = {
  idle: ["streaming"],
  streaming: ["streaming", "completed", "aborted", "failed"],
  completed: ["idle", "streaming"],
  aborted: ["idle", "streaming"],
  failed: ["idle", "streaming"],
};

export function canTransitionStreamState(
  from: StreamState,
  to: StreamState
): boolean {
  return STREAM_TRANSITIONS[from].includes(to);
}

export function isStreamTerminal(state: StreamState): boolean {
  return state === "completed" || state === "aborted" || state === "failed";
}

export function isStreamGenerationCurrent(
  activeGeneration: number,
  eventGeneration: number
): boolean {
  return activeGeneration > 0 && eventGeneration === activeGeneration;
}

export const MERGE_ELIGIBLE_COLUMN_STATES: readonly StreamState[] = [
  "completed",
];

export function isColumnMergeEligible(state: StreamState): boolean {
  return MERGE_ELIGIBLE_COLUMN_STATES.includes(state);
}

export function canCommitComparisonMerge(
  selectedSectionCount: number,
  columnStates: readonly StreamState[]
): boolean {
  if (selectedSectionCount <= 0) return false;
  if (columnStates.length === 0) return false;
  return columnStates.every((s) => isColumnMergeEligible(s));
}
