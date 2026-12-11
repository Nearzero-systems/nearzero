import { DEPLOY_SUMMARY_CAPABILITY } from "./deploy-summary.ts";
import type { StepPart, TurnPart } from "./types.ts";

/**
 * Steps folded into one row (spec 35.2), the way a person reads a long answer: what was done,
 * in a line, opened only when they want the detail.
 */
export interface StepGroup {
  kind: "steps";
  /** The first step's key, so the row keeps its place (and stays open) as the run grows. */
  key: string;
  steps: StepPart[];
}

export type AnswerPiece = TurnPart | StepGroup;

/** Steps that always keep their own row: what they show under it is the point of them. */
function standalone(step: StepPart): boolean {
  return step.capability === DEPLOY_SUMMARY_CAPABILITY;
}

/**
 * The answer's parts with each run of two or more finished steps folded into one row (spec 35.2).
 * Only steps that succeeded fold: one running, failed, stopped or waiting for permission keeps
 * its own row, so nothing that needs the person's eye is folded away. A run that grows while the
 * Agent works keeps its first step's key, so the row stays where it is and only its count moves.
 */
export function foldSteps(parts: readonly TurnPart[]): AnswerPiece[] {
  const pieces: AnswerPiece[] = [];
  let run: StepPart[] = [];
  const flush = () => {
    const first = run[0];
    if (run.length >= 2 && first)
      pieces.push({ kind: "steps", key: `steps:${first.key}`, steps: run });
    else pieces.push(...run);
    run = [];
  };
  for (const part of parts) {
    if (part.kind === "step" && part.state === "succeeded" && !standalone(part)) {
      run.push(part);
      continue;
    }
    flush();
    pieces.push(part);
  }
  flush();
  return pieces;
}

/** The folded row's words: "3 steps", then what they did in order, each said once. */
export function stepGroupSummary(steps: readonly StepPart[]): { title: string; detail: string } {
  const labels: string[] = [];
  for (const step of steps) if (!labels.includes(step.label)) labels.push(step.label);
  return { title: `${steps.length} steps`, detail: labels.join(" · ") };
}
