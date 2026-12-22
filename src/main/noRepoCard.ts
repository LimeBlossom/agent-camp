/** A card that names no project, branch or tests handoff has no repo work to commit or merge (research, writing). */
export function noRepoCard(card: { project?: unknown; branch?: unknown; resolvedBranch?: unknown; testsReady?: unknown } | undefined): boolean {
  if (!card) return false;
  const named = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';
  return !named(card.project) && !named(card.branch) && !named(card.resolvedBranch) && !card.testsReady;
}
