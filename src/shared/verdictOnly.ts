// Card 435: a visual-judgment card whose deliverable is a verdict has nothing to merge, so its done needs no code review.
// A branch diff is merge-worthy unless every changed file sits under a worker scratch or measurement-output prefix.

import { cardSteps, type StepsCard } from './cardSteps';

export const VERDICT_SCRATCH_PREFIXES: readonly string[] = ['docs/measurements/', 'out/', 'research/'];

export function isVerdictScratchFile(file: string): boolean {
  return VERDICT_SCRATCH_PREFIXES.some((p) => file.startsWith(p));
}

/** Every step is the look. A card with a step of another kind may have commits on another worker's branch, so one
 *  branch cannot show there is nothing to merge. */
export function isPictureCheck(card: StepsCard): boolean {
  return cardSteps(card).every((s) => s.kind === 'visual-judgment');
}

/** True when the card is a picture check and no changed file is outside the scratch prefixes (an empty diff counts). */
export function verdictOnlyDiff(card: StepsCard, files: readonly string[]): boolean {
  return isPictureCheck(card) && files.every(isVerdictScratchFile);
}
