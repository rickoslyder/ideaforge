import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  canCommitComparisonMerge,
  canTransitionStreamState,
  isStreamGenerationCurrent,
  isStreamTerminal,
  type StreamState,
} from "@/lib/state/workflow-stream-machine";
import type {
  SelectedModel,
  ComparisonColumn,
  CherryPickedSection,
  ComparisonMode,
} from "@/types/comparison";

interface ComparisonState {
  // Selected models for comparison
  selectedModels: SelectedModel[];
  maxModels: number;

  // Monotonic stream generation counter for fencing stale chunks
  activeGeneration: number;

  // Comparison columns with streaming state
  columns: Record<string, ComparisonColumn>;

  // View mode
  mode: ComparisonMode;

  // Cherry-picked sections
  cherryPickedSections: CherryPickedSection[];

  // Actions
  addModel: (model: SelectedModel) => void;
  removeModel: (modelId: string) => void;
  clearModels: () => void;
  setMaxModels: (max: number) => void;

  beginStreamGeneration: () => number;
  invalidateGeneration: () => number;
  beginColumnStream: (modelId: string, generation: number) => boolean;
  applyColumnChunk: (
    modelId: string,
    generation: number,
    patch: Partial<ComparisonColumn>
  ) => boolean;
  finishColumnStream: (
    modelId: string,
    generation: number,
    terminalState: "completed" | "aborted" | "failed",
    error?: string
  ) => boolean;

  updateColumn: (modelId: string, update: Partial<ComparisonColumn>) => void;
  clearColumns: () => void;

  setMode: (mode: ComparisonMode) => void;

  addCherryPick: (section: CherryPickedSection) => void;
  removeCherryPick: (sectionId: string) => void;
  clearCherryPicks: () => void;
  reorderCherryPicks: (fromIndex: number, toIndex: number) => void;
  canCommitMerge: () => boolean;
}

function makeIdleColumn(modelId: string, generation: number): ComparisonColumn {
  return {
    modelId,
    content: "",
    isStreaming: false,
    streamState: "idle",
    streamGeneration: generation,
  };
}

export const useComparisonStore = create<ComparisonState>()(
  persist(
    (set, get) => ({
      selectedModels: [],
      maxModels: 4,
      activeGeneration: 0,
      columns: {},
      mode: "side-by-side",
      cherryPickedSections: [],

      addModel: (model) =>
        set((state) => {
          if (state.selectedModels.length >= state.maxModels) {
            return state;
          }
          if (state.selectedModels.some((m) => m.id === model.id)) {
            return state;
          }
          return {
            selectedModels: [...state.selectedModels, model],
            columns: {
              ...state.columns,
              [model.id]: makeIdleColumn(model.id, state.activeGeneration),
            },
          };
        }),

      removeModel: (modelId) =>
        set((state) => {
          const newColumns = { ...state.columns };
          delete newColumns[modelId];
          return {
            selectedModels: state.selectedModels.filter((m) => m.id !== modelId),
            columns: newColumns,
            cherryPickedSections: state.cherryPickedSections.filter(
              (s) => s.modelId !== modelId
            ),
          };
        }),

      clearModels: () =>
        set((state) => ({
          selectedModels: [],
          activeGeneration: state.activeGeneration + 1,
          columns: {},
          cherryPickedSections: [],
        })),

      setMaxModels: (max) => set({ maxModels: max }),

      beginStreamGeneration: () => {
        const nextGen = get().activeGeneration + 1;
        set((state) => ({
          activeGeneration: nextGen,
          cherryPickedSections: [],
          columns: Object.fromEntries(
            state.selectedModels.map((m) => [m.id, makeIdleColumn(m.id, nextGen)])
          ),
        }));
        return nextGen;
      },

      invalidateGeneration: () => {
        const nextGen = get().activeGeneration + 1;
        set((state) => {
          const updatedColumns: Record<string, ComparisonColumn> = {};
          for (const [id, col] of Object.entries(state.columns)) {
            const current: StreamState = col.streamState ?? (col.isStreaming ? "streaming" : "idle");
            const nextState: StreamState =
              current === "streaming" && canTransitionStreamState(current, "aborted")
                ? "aborted"
                : current;
            updatedColumns[id] = {
              ...col,
              isStreaming: false,
              streamState: nextState,
            };
          }
          return {
            activeGeneration: nextGen,
            columns: updatedColumns,
          };
        });
        return nextGen;
      },

      beginColumnStream: (modelId, generation) => {
        const state = get();
        if (!isStreamGenerationCurrent(state.activeGeneration, generation)) {
          return false;
        }
        const existing = state.columns[modelId] ?? makeIdleColumn(modelId, generation);
        const currentState: StreamState = existing.streamState ?? "idle";
        if (!canTransitionStreamState(currentState, "streaming")) {
          return false;
        }
        set((s) => ({
          columns: {
            ...s.columns,
            [modelId]: {
              ...existing,
              content: "",
              error: undefined,
              isStreaming: true,
              streamState: "streaming",
              streamGeneration: generation,
            },
          },
        }));
        return true;
      },

      applyColumnChunk: (modelId, generation, patch) => {
        const state = get();
        if (!isStreamGenerationCurrent(state.activeGeneration, generation)) {
          return false;
        }
        const existing = state.columns[modelId];
        if (!existing || existing.streamGeneration !== generation) {
          return false;
        }
        const currentState: StreamState = existing.streamState ?? "idle";
        if (isStreamTerminal(currentState) || !canTransitionStreamState(currentState, "streaming")) {
          return false;
        }
        set((s) => ({
          columns: {
            ...s.columns,
            [modelId]: {
              ...s.columns[modelId],
              ...patch,
              isStreaming: true,
              streamState: "streaming",
              streamGeneration: generation,
            },
          },
        }));
        return true;
      },

      finishColumnStream: (modelId, generation, terminalState, error) => {
        const state = get();
        if (!isStreamGenerationCurrent(state.activeGeneration, generation)) {
          return false;
        }
        const existing = state.columns[modelId];
        if (!existing || existing.streamGeneration !== generation) {
          return false;
        }
        const currentState: StreamState = existing.streamState ?? "streaming";
        if (!canTransitionStreamState(currentState, terminalState)) {
          return false;
        }
        set((s) => ({
          columns: {
            ...s.columns,
            [modelId]: {
              ...s.columns[modelId],
              isStreaming: false,
              streamState: terminalState,
              error: terminalState === "failed" ? error : undefined,
            },
          },
        }));
        return true;
      },

      updateColumn: (modelId, update) =>
        set((state) => ({
          columns: {
            ...state.columns,
            [modelId]: {
              ...state.columns[modelId],
              ...update,
            },
          },
        })),

      clearColumns: () =>
        set((state) => ({
          activeGeneration: state.activeGeneration + 1,
          columns: Object.fromEntries(
            state.selectedModels.map((m) => [
              m.id,
              makeIdleColumn(m.id, state.activeGeneration + 1),
            ])
          ),
        })),

      setMode: (mode) => set({ mode }),

      addCherryPick: (section) =>
        set((state) => {
          const col = Object.hasOwn(state.columns, section.modelId)
            ? state.columns[section.modelId]
            : undefined;
          // Enforce merge soundness: cherry-picking is ONLY permitted from completed columns
          if (!col || col.streamState !== "completed") {
            return state;
          }
          const existing = state.cherryPickedSections.findIndex(
            (s) => s.sectionId === section.sectionId
          );
          if (existing >= 0) {
            const updated = [...state.cherryPickedSections];
            updated[existing] = section;
            return { cherryPickedSections: updated };
          }
          return {
            cherryPickedSections: [...state.cherryPickedSections, section],
          };
        }),

      removeCherryPick: (sectionId) =>
        set((state) => ({
          cherryPickedSections: state.cherryPickedSections.filter(
            (s) => s.sectionId !== sectionId
          ),
        })),

      clearCherryPicks: () => set({ cherryPickedSections: [] }),

      reorderCherryPicks: (fromIndex, toIndex) =>
        set((state) => {
          if (
            fromIndex < 0 ||
            fromIndex >= state.cherryPickedSections.length ||
            toIndex < 0 ||
            toIndex >= state.cherryPickedSections.length
          ) {
            return state;
          }
          const updated = [...state.cherryPickedSections];
          const [removed] = updated.splice(fromIndex, 1);
          updated.splice(toIndex, 0, removed);
          return { cherryPickedSections: updated };
        }),

      canCommitMerge: () => {
        const state = get();
        const involvedModelIds = Array.from(
          new Set(state.cherryPickedSections.map((s) => s.modelId))
        );
        const states: StreamState[] = involvedModelIds.map((id) => {
          const col = state.columns[id];
          if (!col) return "failed";
          if (col.streamState) return col.streamState;
          if (col.error) return "failed";
          return col.isStreaming ? "streaming" : "completed";
        });
        return canCommitComparisonMerge(state.cherryPickedSections.length, states);
      },
    }),
    {
      name: "ideaforge-comparison",
      partialize: (state) => ({
        selectedModels: state.selectedModels,
        maxModels: state.maxModels,
        mode: state.mode,
      }),
    }
  )
);
