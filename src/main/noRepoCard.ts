import { cardSteps } from '../shared/cardSteps';
import { isWorkKind, type WorkKind } from '../shared/workKind';

export interface RepoWorkCard {
  project?: unknown;
  branch?: unknown;
  resolvedBranch?: unknown;
  testsReady?: unknown;
  kind?: unknown;
  steps?: unknown;
  tests?: unknown;
  hotFile?: unknown;
}

/** Kinds whose output is commits: such a card always has repo work, even when its worker runs in the wrong directory. */
const REPO_WORK_KINDS: readonly WorkKind[] = ['code', 'coverage', 'neural-net'];

const named = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

/** The card itself names repo work: a branch, a resolved branch or a tests handoff. */
export function declaresRepoWork(card: RepoWorkCard): boolean {
  return named(card.branch) || named(card.resolvedBranch) || !!card.testsReady;
}

/** A card whose fields name no repo work to commit or merge (research, writing, one picture). Every card has a project,
 *  so the project says nothing by itself: the kind of every step decides. A card with no kind counts as code once it
 *  names a project. The fields cannot see commits: finish_card also looks for the card's branches (cardRepoWork.ts). */
export function noRepoCard(card: RepoWorkCard | undefined): boolean {
  if (!card) return false;
  // A hot file review is read-only by definition, project or not.
  if (card.hotFile) return true;
  if (declaresRepoWork(card)) return false;
  if (!isWorkKind(card.kind) && !(Array.isArray(card.steps) && card.steps.length)) return !named(card.project);
  return cardSteps(card).every((s) => s.kind !== undefined && !REPO_WORK_KINDS.includes(s.kind));
}
