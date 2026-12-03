import type { Phase } from "@/lib/db/types";
import {
  PHASE_ORDER,
  PROJECT_PHASES,
  canAccessProjectPhase,
  canTransitionProjectPhase,
} from "@/lib/state/workflow-stream-machine";

export type { Phase };
export { canTransitionProjectPhase };

export interface PhaseConfig {
  id: Phase;
  label: string;
  description: string;
  icon: string;
}

export const PHASE_CONFIGS: PhaseConfig[] = [
  {
    id: "request",
    label: "Request",
    description: "Refine your idea into a structured request",
    icon: "MessageSquare",
  },
  {
    id: "spec",
    label: "Specification",
    description: "Generate a detailed technical specification",
    icon: "FileText",
  },
  {
    id: "plan",
    label: "Plan",
    description: "Create a step-by-step implementation plan",
    icon: "ListChecks",
  },
];

export function getPhaseIndex(phase: Phase): number {
  return PHASE_ORDER[phase];
}

export function getNextPhase(phase: Phase): Phase | null {
  const index = PHASE_ORDER[phase];
  if (index < PROJECT_PHASES.length - 1) {
    return PROJECT_PHASES[index + 1];
  }
  return null;
}

export function getPreviousPhase(phase: Phase): Phase | null {
  const index = PHASE_ORDER[phase];
  if (index > 0) {
    return PROJECT_PHASES[index - 1];
  }
  return null;
}

export function isPhaseComplete(
  currentPhase: Phase,
  checkPhase: Phase
): boolean {
  return PHASE_ORDER[checkPhase] < PHASE_ORDER[currentPhase];
}

export function canAccessPhase(currentPhase: Phase, targetPhase: Phase): boolean {
  return canAccessProjectPhase(currentPhase, targetPhase);
}
