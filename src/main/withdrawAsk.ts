/** Card task-20261224195745-1002: the Boss takes back an unanswered ask they wrote. Lime's answer is never written:
 *  the ask is dismissed as superseded, so a late reply to it routes nothing. */
import { isRaw, joinNote, type Raw, text } from './taskPatchShared';

type Ask = { q?: unknown; a?: unknown; askedBy?: unknown; askedAt?: unknown; dismissedAt?: unknown };

/** Folds a withdrawAsk into `patch`; a returned string is the refusal. */
export function planWithdrawAsk(card: Raw, b: Raw, sender: string, isBoss: boolean, now: string, patch: Raw): string | undefined {
  if (!isBoss || sender === 'harness') return 'only the Boss withdraws an ask they wrote';
  const raw = b.withdrawAsk;
  if (!isRaw(raw) || !text(raw.reason)) return 'withdrawAsk needs {reason}';
  if (b.humanQAAppend !== undefined) return 'withdraw and ask in two patches';
  const open = (e: Ask): boolean => !e.a && !e.dismissedAt;
  const qa = Array.isArray(card.humanQA) ? (card.humanQA as Ask[]) : [];
  const taken = qa.filter((e) => open(e) && e.askedBy === sender);
  const held = isRaw(card.heldAsk) && isRaw(card.heldAsk.entry) && card.heldAsk.entry.askedBy === sender;
  if (!taken.length && !held) return 'no unanswered ask that you wrote is on this card';
  const stillOpen = qa.some((e) => open(e) && !taken.includes(e));
  if (taken.length) patch.humanQA = qa.map((e) => (taken.includes(e) ? { ...e, dismissedAt: now, supersededBy: now } : e));
  if (held) patch.heldAsk = undefined;
  const action = card.approveAction;
  if (isRaw(action) && taken.some((e) => e.q === action.q)) patch.approveAction = undefined;
  // A held ask never reached Lime, so it never blocked the card or put it up for review.
  const unblocks = !!taken.length && !stillOpen;
  if (unblocks && isRaw(card.review) && card.review.by === 'lime') patch.review = undefined;
  if (unblocks && card.status === 'blocked' && patch.status === undefined) patch.status = 'todo';
  const prior = patch.notes !== undefined ? patch.notes : card.notes;
  patch.notes = joinNote(prior, `ask to Lime withdrawn by ${sender}: ${String(raw.reason).trim()}`) ?? prior;
  return undefined;
}
