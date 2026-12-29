import { cardSteps, stepsError } from './cardSteps';
import type { OpenCard } from './openCards';

export interface PoolCard extends OpenCard {
  assignment?: unknown;
  preferredAssignee?: unknown;
  preferredUntil?: unknown;
  claimId?: unknown;
  claimedAt?: unknown;
  claimStartedAt?: unknown;
  baseCheck?: { by?: unknown };
  testsReady?: { then?: unknown };
  project?: unknown;
  kind?: unknown;
  lane?: unknown;
  engine?: unknown;
  steps?: unknown;
  needs?: unknown;
  netAllow?: unknown;
  approvalRequired?: unknown;
  approveAction?: unknown;
  reviewPassed?: unknown;
  humanQA?: unknown;
  heldAnswer?: unknown;
  backloggedAt?: unknown;
  supersededBy?: unknown;
}

export const POOL_KINDS = ['code', 'research', 'neural-net'] as const;
export type PoolKind = typeof POOL_KINDS[number];
const generic = (kind: unknown): kind is PoolKind => (POOL_KINDS as readonly unknown[]).includes(kind);
export { generic as isPoolKind };

/** A step with no kind is the default 'work' step and counts as code, like a card with no kind. */
export const stepKind = (step: { kind?: unknown }): unknown => step.kind ?? 'code';

/** The worker kind a step needs, or undefined for a step no pool worker takes. Card 601: a design step is the same
 *  worker's reasoning work as code, so it needs a code worker (the deflake and known-red fix cards start with one). */
export function poolStepKind(step: { kind?: unknown }): PoolKind | undefined {
  const kind = stepKind(step);
  if (kind === 'design') return 'code';
  return generic(kind) ? kind : undefined;
}

export function poolKinds(card: PoolCard): PoolKind[] {
  if (card.kind != null && !generic(card.kind)) return [];
  if (card.steps != null && stepsError(card.steps)) return [];
  const kinds = cardSteps(card).map(poolStepKind);
  return kinds.every((k): k is PoolKind => k !== undefined) ? kinds : [];
}

/** `closing` is a patch that closes the card (status done) or supersedes it: the card leaves the pool's work, so the
 *  manual-assignment rule does not apply to it (card 3064). The project and kind checks still do. */
export function poolWorkError(card: PoolCard, closing = false): string | undefined {
  if (typeof card.project !== 'string' || !card.project.trim()) return 'A pool card needs a project.';
  if (!poolKinds(card).length) return 'Pool cards require generic code, research or neural-net across all steps.';
  // approvalRequired and needs do not keep a card out of the pool (card 1838): approvalRequired only holds the
  // merge for Lime, and needs are matched to a worker's capability list. A branch someone already owns
  // (approveAction, reviewPassed) stays a manual choice. A netAllow list follows the card (card 1170): jailAllow reads
  // it from the doing card's assignee, so the claiming worker gets exactly that list and no default widens.
  if (!closing && (card.approveAction || card.reviewPassed ||
      (card.needs != null && !Array.isArray(card.needs)) ||
      (card.netAllow != null && !Array.isArray(card.netAllow)))) {
    return 'Cards with an approve action, a passed review or a malformed network allow list need manual assignment.';
  }
}

const REQUEUE_NOTE = /re-queued to pool: (\S+) (?:not free|unavailable)/g;

/** The worker a card is held for while its preferredUntil has not passed, else null. */
export function reservedFor(card: { preferredAssignee?: unknown; preferredUntil?: unknown }, now: number): string | null {
  if (typeof card.preferredAssignee !== 'string' || !card.preferredAssignee || typeof card.preferredUntil !== 'string') return null;
  const until = Date.parse(card.preferredUntil);
  return Number.isFinite(until) && until > now ? card.preferredAssignee : null;
}

/** The worker a card last sat with: its assignee, else the last "re-queued to pool: X" note, else its preferred assignee. */
export function previousAssignee(card: PoolCard & { notes?: unknown }): string {
  if (typeof card.assignee === 'string' && card.assignee) return card.assignee;
  const notes = typeof card.notes === 'string' ? [...card.notes.matchAll(REQUEUE_NOTE)] : [];
  if (notes.length) return notes[notes.length - 1][1];
  return typeof card.preferredAssignee === 'string' ? card.preferredAssignee : '';
}

/** A card with a step kind that is not generic (video, visual-judgment, ...) needs a chosen worker, not the pool. */
export function needsChosenWorker(card: PoolCard): boolean {
  if (card.steps != null && stepsError(card.steps)) return false;
  if (card.kind != null && !generic(card.kind) && typeof card.kind === 'string') return true;
  return cardSteps(card).some((step) => poolStepKind(step) === undefined);
}

/** The capabilities a worker is configured for; undefined when the worker is not modelled (a manual assignee outside the pool config). */
export type WorkerNeedsLookup = (id: string) => readonly string[] | undefined;

/** False only when the worker is modelled and lacks a capability (unity, network, chrome) the card needs. */
function workerHasNeeds(card: PoolCard, id: string, lookup?: WorkerNeedsLookup): boolean {
  const have = lookup?.(id);
  return have === undefined || poolNeeds(card).every((n) => have.includes(n));
}

/** The refusal's fix: the non-generic step kinds, the eligible assignees (previous assignee first) and a corrected patch. */
export function poolRefusalFix(card: PoolCard & { notes?: unknown }, workers: readonly string[], bossId?: string, workerNeeds?: WorkerNeedsLookup): string {
  const kinds = [...new Set(cardSteps(card).map(stepKind).filter((k) => !generic(k)))];
  const prev = previousAssignee(card);
  const list = [...new Set([prev, ...workers].filter((id) => id && id !== bossId && workerHasNeeds(card, id, workerNeeds)))];
  const steps = `Steps of kind ${kinds.join(', ') || 'other'} cannot be pool work: assign a worker directly.`;
  if (!list.length) {
    const needs = poolNeeds(card);
    return ` ${steps} No worker is eligible${needs.length ? `: none is configured with the needs of this card (${needs.join(', ')})` : ''}; ask Lime to configure one.`;
  }
  const patch = JSON.stringify({ id: card.id, assignment: 'manual', assignee: list[0] });
  return ` ${steps} Eligible assignees, previous assignee first: ${list.join(', ')}. Corrected patch: ${patch}`;
}

/** The capabilities (unity, network) a pool card needs; a worker must list every one to claim it. */
export function poolNeeds(card: PoolCard): string[] {
  return Array.isArray(card.needs) ? card.needs.filter((n): n is string => typeof n === 'string') : [];
}

/** A card held for the question it owes Lime (askHold) is finished work and waits the same way.
 *  A card whose done waits on the Boss or Lime is not pool work: every automatic pool path leaves it on its assignee
 *  with its wait (card 2428). The waits are a Boss review (card.review, kept after an auto-merge until the Boss closes
 *  the card), the Camp merge gate (card.verifying), a merge ask (card.approveAction, or card.heldAsk) and a Boss hold that keeps the
 *  done (bossTriage.done; a quiet-hold park keeps none, so it stays its worker's). merges[] alone does not
 *  count: it keeps every earlier round's merge, so a card sent back after a merge (a rework or a Boss todo/doing patch
 *  clears review) or a later step of a multi-step card is ordinary work again. */
export function doneAwaitsBoss(card: { assignee?: unknown; review?: unknown; verifying?: unknown; approveAction?: unknown; heldAsk?: unknown; askHold?: unknown; bossTriage?: unknown }): boolean {
  const hold = card.bossTriage as { done?: unknown } | undefined;
  // A held merge ask (card 3961) on a card nobody has waits like a released one, so the pool leaves it alone. An
  // assigned card stays its worker's (the ask goes up after their done), and a fix round sent back is pool work.
  const held = card.heldAsk as { fixing?: unknown } | undefined;
  const askHeld = !!held && !held.fixing && !card.assignee;
  return !!card.review || !!card.verifying || !!card.approveAction || askHeld || !!card.askHold || !!hold?.done;
}

export function queuedPoolCard(card: PoolCard): boolean {
  return card.assignment === 'pool' && !!card.id && (card.assignee === undefined || card.assignee === '') &&
    !card.claimId && !card.claimedAt && !card.claimStartedAt && !poolWorkError(card) &&
    // Card 3523: a hand-off releases the assignee while the done still waits on the Boss; it is not pool work until that ends.
    !doneAwaitsBoss(card as Parameters<typeof doneAwaitsBoss>[0]);
}
