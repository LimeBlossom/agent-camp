// Work queued for a head (a review, a verdict, a held ask, a test run) is dropped once that head is sent back.
// Every place a result for a head is routed onward asks dropSentBackWork first (test/sent-back-work.test.cjs).
import type { HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';
import { evidenceSupplied } from './limeFailedAsk';

/** Which send-back was the card's latest when a piece of work was queued. */
export function sendBackMark(card: HiveTask): string {
  return `${card.sendBacks ?? 0}:${card.sentBackHead?.at ?? ''}`;
}

/** Whether `head` is the card's sent-back head or an ancestor of it. */
export function coversSentBack(hive: HiveManager, card: HiveTask, head: string, dir?: string): boolean {
  const sent = card.sentBackHead;
  if (!sent || evidenceSupplied(card, head)) return false;
  const at = dir ?? card.testsReady?.worktree ?? (card.approveAction as { worktree?: string } | undefined)?.worktree;
  return head === sent.head || (!!at && hive.headAtOrBefore(at, head, sent.head));
}

export type SentBackWorkKind = 'review-open' | 'review-send-back' | 'review-accept' | 'review-boss-ask' | 'held-ask' | 'approved-run' | 'landed-findings';

export interface QueuedWork {
  cardId: string;
  head?: string;
  /** The tip `head` was rebased from. */
  headFrom?: string;
  dir?: string;
  /** sendBackMark when the work was queued; without it only the head decides. */
  mark?: string;
}

const logged = new WeakMap<HiveManager, Set<string>>();

/** True (with one log row per send-back and kind) when the card was sent back for this work, so it must go no further.
 *  A head newer than the sent-back one is never dropped. */
export function dropSentBackWork(hive: HiveManager, what: SentBackWorkKind, work: QueuedWork): boolean {
  const card = hive.cardRecord(work.cardId) as HiveTask | null;
  // A merge:false card has no commits to tell a fixed result from a rejected one.
  if (!card || card.merge === false) return false;
  const now = sendBackMark(card);
  if (work.mark === now) return false;
  const sent = card.sentBackHead;
  const since = work.mark !== undefined;
  // Sent back after the work was queued with no head on record for it: nothing shows the work is newer.
  const unrecorded = since && (!work.head || !sent || work.mark?.slice(work.mark.indexOf(':') + 1) === sent.at);
  const covered = [work.head, work.headFrom].some((h) => !!h && coversSentBack(hive, card, h, work.dir));
  if (!unrecorded && !covered) return false;
  const key = [card.id, what, now].join('\0');
  const seen = logged.get(hive) ?? new Set<string>();
  logged.set(hive, seen);
  if (!seen.has(key)) {
    seen.add(key);
    hive.appendLog({ kind: 'sent-back-work-dropped', id: card.id, what, head: work.head ?? null, sentBackHead: sent?.head ?? null, sentBackAt: sent?.at ?? null, by: sent?.by ?? null, reason: covered ? 'this head was sent back' : 'sent back after this work was queued, with no head on record' });
  }
  return true;
}
