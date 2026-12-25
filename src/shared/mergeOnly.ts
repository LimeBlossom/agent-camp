/** Merge-only floor mode: a todo card with no work behind it is held; anything that already has a branch, a review, a
 *  send-back or a claim still runs so the merge queue can drain. Ambiguity resolves toward letting the card run. */

/** The card fields that mean work already exists behind the card (one list; every gate reads it). */
export interface MergeOnlyCard {
  id?: string;
  status?: string;
  branch?: unknown;
  resolvedBranch?: unknown;
  priorBranches?: unknown;
  testsReady?: unknown;
  reviewPassed?: unknown;
  approveAction?: unknown;
  sendBacks?: unknown;
  reviewSendBacks?: unknown;
  sentBackHead?: unknown;
  queueDecline?: unknown;
  suiteDecline?: unknown;
  reviewOf?: unknown;
  review?: unknown;
  reviewHistory?: unknown;
  stepsDone?: unknown;
  handedOff?: unknown;
  heldAnswer?: unknown;
  claimId?: unknown;
  claimedAt?: unknown;
  claimStartedAt?: unknown;
  preferredAssignee?: unknown;
  preferredUntil?: unknown;
  dirtyWorktreeWait?: unknown;
  branchHeldWait?: unknown;
}

const set = (v: unknown): boolean => (typeof v === 'string' ? v.trim() !== '' : Array.isArray(v) ? v.length > 0 : !!v);
const positive = (v: unknown): boolean => typeof v === 'number' && v > 0;

/** True when the card has work in flight toward the merge queue: not todo, or any marker of earlier work or a claim. */
export function hasWorkInFlight(card: MergeOnlyCard): boolean {
  if (card.status !== 'todo') return true;
  return set(card.branch) || set(card.resolvedBranch) || set(card.priorBranches) || set(card.stepsDone) || set(card.reviewHistory) ||
    !!(card.testsReady || card.reviewPassed || card.approveAction || card.sentBackHead || card.queueDecline || card.suiteDecline ||
      card.reviewOf || card.review || card.handedOff || card.heldAnswer || card.claimId || card.claimedAt || card.claimStartedAt ||
      (card.preferredAssignee && card.preferredUntil) || card.dirtyWorktreeWait || card.branchHeldWait) ||
    positive(card.sendBacks) || positive(card.reviewSendBacks);
}

/** True while merge-only holds this card: the mode is on and the card is a todo with nothing behind it. */
export function mergeOnlyHolds(on: boolean, card: MergeOnlyCard): boolean {
  return on && !hasWorkInFlight(card);
}

/** A dormant worker is not woken when merge-only holds every open card it has and no mail wakes it. */
export function mergeOnlyHoldsWake(on: boolean, f: { live: boolean; hasMail: boolean; cards: readonly MergeOnlyCard[] }): boolean {
  return on && !f.live && !f.hasMail && f.cards.length > 0 && f.cards.every((c) => !hasWorkInFlight(c));
}

export const MERGE_ONLY_REFUSAL = 'Merge-only mode is on: Lime paused new work to clear the merge queue. This card has no branch or review yet, so it stays todo until merge-only is switched off.';

/** One line for the Boss's floor view; empty when the mode is off. */
export function mergeOnlyLines(on: boolean): string[] {
  return on ? ['MERGE-ONLY: new dispatch is paused; fresh todo cards do not start until Lime switches it off. Branches already in or bound for the merge queue (send-backs, reviews, conflict rounds, the gate) still run.'] : [];
}

/** Keeps the skip log to one entry per interval: the first skip logs at once, later ones collect and flush when the interval passes. */
export class MergeOnlySkipLog {
  private last = -Infinity;
  private pending = new Set<string>();
  constructor(private readonly intervalMs = 10 * 60_000) {}

  /** Records a skipped card; returns the card ids to log now, or null while rate-limited. */
  note(cardId: string, now: number): string[] | null {
    this.pending.add(cardId);
    if (now - this.last < this.intervalMs) return null;
    this.last = now;
    const ids = [...this.pending];
    this.pending.clear();
    return ids;
  }
}
