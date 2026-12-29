/** Whether a card can still take the result of a Unity run or job filed for it. */
import { isCardBlocked } from '../shared/waitingOn';
import { inReview } from './mergeNote';

/** Why a card a request blocked may not go back to doing, or null when it may. The card must
 *  still be blocked by the worker that filed the request, and not held for a reason of its own
 *  (a parked or backlogged card, a superseded one, an open question for Lime, a finished card
 *  in merge review). */
export function cardResumeRefusal(card: Record<string, unknown> | null | undefined, agentId: string): string | null {
  if (!card) return 'the card is not in the ledger';
  const waitingUnity = Boolean(card.unityBroker) || card.openBrokerRequest === true;
  if (!waitingUnity && card.status !== 'blocked') return `the card is not blocked (it is ${String(card.status)})`;
  if (card.assignee !== agentId) return `the card's assignee is not ${agentId}`;
  if (card.parkedFrom !== undefined) return 'the card was parked by closing time, and unpark restores it';
  if (card.backloggedAt) return 'the card is backlogged';
  if (card.supersededBy) return 'the card is superseded';
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  if (qa.some((q) => q && typeof q === 'object' && !(q as { a?: unknown }).a && !(q as { dismissedAt?: unknown }).dismissedAt)) {
    return 'a question for Lime is open on the card';
  }
  if (inReview(card)) return 'the card is in merge review';
  return null;
}

/** cardResumeRefusal, but a closing-time park takes its worker's result and stays parked: the wait would outlive the run. */
export function cardResultRefusal(card: Record<string, unknown> | null | undefined, agentId: string): string | null {
  return card && card.assignee === agentId && card.parkedFrom !== undefined ? null : cardResumeRefusal(card, agentId);
}

/** An unnamed request links to its worker's only active card when that card is doing. A blocked card
 *  is never linked implicitly: the worker names it with cardId. */
export function linkableCard(card: Record<string, unknown> | null | undefined): boolean {
  return card?.status === 'doing' && !isCardBlocked(card, []);
}

/** A card that a finished run can still report to; the worker's own restart park still takes it. */
export function cardTakesResult(card: Record<string, unknown> | null | undefined, agentId: string): boolean {
  if (!card) return false;
  if (restartParkedBy(card, agentId)) return true;
  // A held card is not asked its status by cardResultRefusal, and a closed one takes no result.
  return card.assignee === agentId && card.status !== 'done' && card.status !== 'closed' && cardResultRefusal(card, agentId) === null;
}

/** Card 564: the worker's own restart park holds the card (assignee '') while the run is in flight; the hive ends the park. */
export function restartParkedBy(card: Record<string, unknown>, agentId: string): boolean {
  return !card.assignee && card.releasedBy === agentId && (card.workerWait as { kind?: string } | undefined)?.kind === 'restart';
}
