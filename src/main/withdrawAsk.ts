/** Card task-20261224195745-1002: the Boss takes back an unanswered ask they wrote, or (card task-20261222055039-611)
 *  the one Camp filed about a failed push. Lime's answer is never written: the ask is dismissed as superseded, so it is
 *  not read as Lime's own dismissal and a late reply to it starts nothing. */
import { hasOpenAsk } from '../shared/openAsk';
import { getUnmetDependencies, type TaskLike } from '../shared/taskDeps';
import { isRaw, joinNote, type Raw, text } from './taskPatchShared';

type Ask = { q?: unknown; a?: unknown; askedBy?: unknown; askedAt?: unknown; dismissedAt?: unknown; answers?: unknown };

/** The answers of the ask Camp files when its own push failed; with the author they identify that ask. */
export const PUSH_ASK_ANSWERS = ['Pushed', 'Leave local'];

const open = (e: Ask): boolean => !e.a && !e.dismissedAt;
const isPushAsk = (e: Ask): boolean => e.askedBy === 'harness' && JSON.stringify(e.answers) === JSON.stringify(PUSH_ASK_ANSWERS);

/** Closes every open ask `match` accepts, folding the change into `patch`; returns those entries. Status is the caller's. */
export function withdrawAsks(card: Raw, patch: Raw, now: string, note: string, match: (e: Ask) => boolean): Ask[] {
  // The same edit may already have rewritten the asks; the withdraw adds to that.
  const prior = Array.isArray(patch.humanQA) ? patch.humanQA : card.humanQA;
  const qa = Array.isArray(prior) ? (prior as Ask[]) : [];
  const taken = qa.filter((e) => open(e) && match(e));
  if (!taken.length) return taken;
  patch.humanQA = qa.map((e) => (taken.includes(e) ? { ...e, dismissedAt: now, supersededBy: now, note } : e));
  const action = card.approveAction;
  if (isRaw(action) && taken.some((e) => e.q === action.q)) patch.approveAction = undefined;
  // A review wait on Lime with no open ask left ends with the ask.
  if (isRaw(card.review) && card.review.by === 'lime' && !hasOpenAsk(patch)) patch.review = undefined;
  return taken;
}

/** Folds a withdrawAsk into `patch`; a returned string is the refusal. */
export function planWithdrawAsk(card: Raw, b: Raw, sender: string, isBoss: boolean, now: string, patch: Raw, cards: readonly TaskLike[]): string | undefined {
  if (!isBoss || sender === 'harness') return 'only the Boss withdraws an ask';
  const raw = b.withdrawAsk;
  if (!isRaw(raw) || !text(raw.reason)) return 'withdrawAsk needs {reason}';
  if (b.humanQAAppend !== undefined) return 'withdraw and ask in two patches';
  const reason = String(raw.reason).trim();
  const held = isRaw(card.heldAsk) && isRaw(card.heldAsk.entry) && card.heldAsk.entry.askedBy === sender;
  const taken = withdrawAsks(card, patch, now, `Withdrawn by ${sender}: ${reason}`, (e) => e.askedBy === sender || isPushAsk(e));
  if (!taken.length && !held) return 'no unanswered ask that you wrote, and no Camp push ask, is on this card';
  if (held) patch.heldAsk = undefined;
  // A held ask never reached Lime, so it never blocked the card. An unfinished dependsOn card keeps it blocked.
  const deps = b.dependsOn !== undefined ? { ...card, dependsOn: b.dependsOn } : card;
  if (taken.length && !hasOpenAsk(patch) && card.status === 'blocked' && patch.status === undefined
    && !getUnmetDependencies(deps as TaskLike, cards).length) patch.status = 'todo';
  const prior = patch.notes !== undefined ? patch.notes : card.notes;
  patch.notes = joinNote(prior, `ask to Lime withdrawn by ${sender}: ${reason}`) ?? prior;
  return undefined;
}

/** The reply to an applied withdraw: whether the card goes on or keeps waiting. */
export function withdrawNote(card: Raw, cards: readonly TaskLike[]): string {
  const unmet = card.status === 'done' ? [] : getUnmetDependencies(card as TaskLike, cards);
  const then = card.status === 'done' ? 'is done'
    : unmet.length ? `waits on ${unmet.join(', ')} (dependsOn)`
      : hasOpenAsk(card) ? "still waits on Lime's other ask"
        : card.status === 'blocked' ? 'stays blocked' : 'goes on';
  return `ask withdrawn; the card ${then}`;
}
