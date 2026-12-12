import { inReview, MERGE_WAIT_NOTE, reviewMerged } from './mergeNote';
import { resolveDoneCard } from './doneCard';

/** The note the harness appends when it parks a card on a worker's done message. */
export const AUTO_BLOCK_NOTE = MERGE_WAIT_NOTE;

export interface DoneMessageLike {
  act?: unknown;
  to?: unknown;
  subject?: unknown;
  body?: unknown;
  conversation?: unknown;
  cardId?: unknown;
}

const hasText = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;

const isOpenCardOf = (t: unknown, sender: string): boolean => {
  const c = t as { assignee?: unknown; status?: unknown } | null;
  return !!c && typeof c === 'object' && c.assignee === sender && (c.status === 'todo' || c.status === 'doing');
};

export type DoneAutoBlock = { id: string; notesAppend: string } | { unresolved: string };

/** The task-patch body that parks a worker's card in Boss review after its done message
 *  to the Boss, `{ unresolved }` when the message names none of the sender's cards (the
 *  harness never guesses the current card), or null when nothing should change. The card
 *  comes from resolveDoneCard, the same resolver auto-merge uses; `wakeCardIds` are the
 *  cards the sender's headless wake ran on. A named card without a brief, or not
 *  todo/doing, or already in an unmerged review, is left alone; a done on a card whose review records a merge re-parks it, which clears that merge. A sender with no todo or doing
 *  card has nothing this could block, so its done is never unresolved. */
export function doneAutoBlockPatch(sender: string, msg: DoneMessageLike, tasks: readonly unknown[], isBossTarget: (to: string) => boolean, wakeCardIds: readonly string[]): DoneAutoBlock | null {
  if (msg.act !== 'done' || typeof msg.to !== 'string' || !isBossTarget(msg.to)) return null;
  if (!tasks.some((t) => isOpenCardOf(t, sender))) return null;
  const r = resolveDoneCard(sender, msg, tasks, wakeCardIds);
  if (!r.card) return { unresolved: r.reason };
  const card = r.card;
  if (card.status !== 'doing' && card.status !== 'todo') return null;
  if (!hasText(card.brief)) return null;
  // A merged review is stale once the worker reports done again: re-park so review restarts without `merged` (the park rewrites review whole).
  if (inReview(card) && !reviewMerged(card)) return null;
  return { id: card.id as string, notesAppend: AUTO_BLOCK_NOTE };
}
