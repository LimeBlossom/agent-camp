// Card 435: a visual-judgment card whose deliverable is a verdict has nothing to merge, so its done needs no code review.
// A branch diff is merge-worthy unless every changed file sits under a worker scratch or measurement-output prefix.

export const VERDICT_SCRATCH_PREFIXES: readonly string[] = ['docs/measurements/', 'out/', 'research/'];

export function isVerdictScratchFile(file: string): boolean {
  return VERDICT_SCRATCH_PREFIXES.some((p) => file.startsWith(p));
}

/** True when the card is a visual-judgment gate and no changed file is outside the scratch prefixes (an empty diff counts). */
export function verdictOnlyDiff(kind: unknown, files: readonly string[]): boolean {
  return kind === 'visual-judgment' && files.every(isVerdictScratchFile);
}
