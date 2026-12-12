import type { StepPart, TurnPart } from "./types.ts";

/**
 * Steps in a row as one list (spec 35.2): what the Agent did, one line each under a hairline,
 * the way the website's demo shows a run.
 */
export interface StepGroup {
  kind: "steps";
  /** The first step's key, so the list keeps its place (and stays open) as the run grows. */
  key: string;
  steps: StepPart[];
}

export type AnswerPiece = TurnPart | StepGroup;

/** A run longer than this shows its last steps and folds the earlier ones (spec 35.2). */
export const STEPS_FOLD_AFTER = 8;
/** How many of a long run's last steps stay in view. */
export const STEPS_SHOWN = 6;

/**
 * The answer's parts with each run of steps, one or more in any state, gathered into one list.
 * Words, a form or a notice between steps end a run. A run that grows while the Agent works keeps
 * its first step's key, so the list stays where it is and only grows.
 */
export function foldSteps(parts: readonly TurnPart[]): AnswerPiece[] {
  const pieces: AnswerPiece[] = [];
  let run: StepPart[] = [];
  const flush = () => {
    const first = run[0];
    if (first) pieces.push({ kind: "steps", key: `steps:${first.key}`, steps: run });
    run = [];
  };
  for (const part of parts) {
    if (part.kind === "step") {
      run.push(part);
      continue;
    }
    flush();
    pieces.push(part);
  }
  flush();
  return pieces;
}

/**
 * Of a run, the steps in view and how many earlier ones fold: none up to STEPS_FOLD_AFTER, else
 * all but the last STEPS_SHOWN, unless the person opened them all. A step that failed, stopped or
 * waits for permission never folds away: the fold ends just before the first one.
 */
export function visibleSteps(
  steps: readonly StepPart[],
  all: boolean,
): { hidden: number; shown: readonly StepPart[] } {
  if (all || steps.length <= STEPS_FOLD_AFTER) return { hidden: 0, shown: steps };
  let hidden = steps.length - STEPS_SHOWN;
  const needsEye = steps.findIndex(
    (step) => step.state !== "succeeded" && step.state !== "running",
  );
  if (needsEye !== -1 && needsEye < hidden) hidden = needsEye;
  if (hidden < 2) return { hidden: 0, shown: steps };
  return { hidden, shown: steps.slice(hidden) };
}
