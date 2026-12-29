// Work queued for a head (a review, a verdict, a held ask, a test run) is dropped once that head is sent back.
// Every place a result for a head is routed onward asks dropSentBackWork first (test/sent-back-work.test.cjs).
import type { HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';
import { gateOriginsOf, gateResolutionsOf, resolvedFromChain } from './gateResolution';
import type { MergeReviewFinding } from './mergeReview';
import { evidenceSupplied } from './limeFailedAsk';
import { sendBackMark, smallCardSkipsReview } from './claudeCardState';
import { mergesOf } from './reviewVerdicts';

export { sendBackMark };

/** A card's ~/.claude files live outside its branch, so new ones are new work at an unmoved git head (card 729). */
const claudeFiles = (card: HiveTask): string => card.claudeChange?.files ?? '';

/** Whether the card carries other ~/.claude files than any sent back with its git head: enough for a done and a new review, never for a merge. */
export function claudeMovedSinceSendBack(card: HiveTask): boolean {
  return !!card.sentBackHead && !(card.sentBackHead.claude ?? ['']).includes(claudeFiles(card));
}

/** Whether a review accepted the sent-back head together with the ~/.claude files the card carries now. */
export function claudeAnsweredSendBack(card: HiveTask): boolean {
  return card.sentBackHead?.claudeAccepted !== undefined && card.sentBackHead.claudeAccepted === claudeFiles(card);
}

/** The accept's patch when new ~/.claude files are what answers the send-back. */
export function claudeAnswer(card: HiveTask): Partial<HiveTask> {
  return card.sentBackHead && claudeMovedSinceSendBack(card) ? { sentBackHead: { ...card.sentBackHead, claudeAccepted: claudeFiles(card) } } : {};
}

/** The open blocking merge-review findings on a head sent back with no code change. No new head brings a new merge
 *  review, so the card's review of that head is the one that judges them. */
export function sentBackFindings(hive: HiveManager, card: HiveTask, repo: string | undefined, head: string | undefined): MergeReviewFinding[] {
  const sent = card.sentBackHead;
  if (!sent?.noCodeChange || sent.head !== head || !repo) return [];
  // A head the merge gate resolved stands on the review of the head it came from (approvedMerge.ts).
  return [head, ...resolvedFromChain(gateResolutionsOf(card), head)].flatMap((h) => hive.mergeReviewer?.openBlocking?.(repo, h) ?? []);
}

/** Whether the card was sent back and no reviewer's accept covers exactly `head`, so a held merge ask for it stays off
 *  ASK ME. A card that gets no review (no reviewer on the floor, or a small card that skips review) waits for none. The accept comes from
 *  the review the worker's done opens; the Boss can also withdraw the ask. */
export function awaitsAccept(hive: HiveManager, card: HiveTask, head: string): boolean {
  if (!card.sentBackHead || claudeAnsweredSendBack(card) || !hive.reviewFlowOn()) return false;
  if (smallCardSkipsReview(card)) return false;
  const accepted = card.reviewPassed?.head;
  return !accepted || !gateOriginsOf(card, head).includes(accepted);
}

/** The mark of a held merge ask that one of Camp's own fix rounds keeps: queued for that round, with no send-back time,
 *  so it waits while the head is unanswered and goes on once the review accepts it. */
export const fixRoundMark = (sendBacks: number): string => `${sendBacks}:`;

/** Whether `head` is the card's sent-back head or an ancestor of it, with nothing since that lets it back. */
export function coversSentBack(hive: HiveManager, card: HiveTask, head: string, dir?: string): boolean {
  const sent = card.sentBackHead;
  if (!sent || evidenceSupplied(card, head) || claudeAnsweredSendBack(card)) return false;
  const at = dir ?? card.testsReady?.worktree ?? (card.approveAction as { worktree?: string } | undefined)?.worktree;
  return head === sent.head || (!!at && hive.headAtOrBefore(at, head, sent.head));
}

/** A head the card records as merged or accepted. `source` is the worker head it was made from; a merge recorded by hand
 *  or by an older Camp has none. */
interface AcceptedHead { head: string; source?: string; repo?: string }

function acceptedHeads(card: HiveTask): AcceptedHead[] {
  const accepts = (Array.isArray(card.reviewHistory) ? card.reviewHistory : []) as { verdict?: string; head?: string; repo?: string }[];
  // A review and an ask name the worker's own head, so that head is its own source.
  const reviewed = [...accepts.filter((e) => e?.verdict === 'accept'), card.reviewPassed, card.approveAction as { head?: string; repo?: string } | undefined]
    .map((e) => ({ head: e?.head, source: e?.head, repo: e?.repo }));
  const merged = mergesOf(card as unknown as Record<string, unknown>).map((m) => ({ head: m.sha, source: m.source, repo: m.repo }));
  const all: (Partial<AcceptedHead> | undefined)[] = [...merged, ...reviewed, card.review?.merged];
  return all.filter((h): h is AcceptedHead => !!h?.head);
}

/** The head a send-back rejects when nothing else names the card's work: what its last merge was made from. */
export function lastMergedHead(card: object): string | undefined {
  const last = mergesOf(card as Record<string, unknown>).at(-1);
  return last?.source ?? last?.sha;
}

/** The send-back as stored, with the heads the card held at that moment: none of them can answer it, unless newer
 *  evidence lets the sent head back. */
function stampSentBack(sent: NonNullable<HiveTask['sentBackHead']>, before: HiveTask): NonNullable<HiveTask['sentBackHead']> {
  // Files sent back at this same head in an earlier round stay sent back.
  const was = before.sentBackHead;
  const earlier = was && was.at !== sent.at && was.head === sent.head ? was.claude ?? [''] : [];
  return { ...sent, claude: [...new Set([...earlier, claudeFiles(before)])], known: [...new Set(acceptedHeads(before).flatMap((h) => (h.source ? [h.source, h.head] : [h.head])))] };
}

/** Every ledger save passes its cards through here (writeTasks), so no writer can store a send-back without `known`. */
export function stampSendBacks(current: unknown[], cards: HiveTask[]): HiveTask[] {
  const stored = new Map((current as (HiveTask | undefined)[]).map((c) => [c?.id, c]));
  return cards.map((card) => {
    const sent = card?.sentBackHead;
    if (!sent?.head) return card;
    const before = stored.get(card.id);
    const was = before?.sentBackHead;
    // The same send-back saved again, often from the caller's own unstamped patch: the stored stamp stays.
    if (was?.at === sent.at) return sent.known || !was.known ? card : { ...card, sentBackHead: { ...was, ...sent } };
    // A card back from the archive is not on the ledger: it keeps the stamp it has.
    if (!before && sent.known) return card;
    return { ...card, sentBackHead: stampSentBack(sent, before ?? card) };
  });
}

/** Whether `entry` is newer work than the sent-back head: true, false, or undefined when git cannot say. The worker head it
 *  was made from decides, since a rebase or cherry-pick of the sent-back work lands under a hash that proves nothing. */
function answersSendBack(hive: HiveManager, card: HiveTask, sent: NonNullable<HiveTask['sentBackHead']>, entry: AcceptedHead): boolean | undefined {
  const made = gateOriginsOf(card, entry.source ?? entry.head);
  if (made.some((h) => evidenceSupplied(card, h))) return true;
  const rejected = gateOriginsOf(card, sent.head);
  if (made.some((h) => rejected.includes(h) || sent.known?.includes(h))) return false;
  const dir = entry.repo ?? card.testsReady?.worktree ?? (card.approveAction as { worktree?: string } | undefined)?.worktree;
  if (!dir) return undefined;
  const within = (a: string, b: string): boolean | undefined => {
    const { status } = hive.gitRead(dir, ['merge-base', '--is-ancestor', a, b]);
    return status === 0 ? true : status === 1 ? false : undefined;
  };
  const covered = made.flatMap((h) => rejected.map((r) => within(h, r)));
  if (covered.includes(true)) return false;
  if (covered.includes(undefined)) return undefined;
  // With no source on record only a commit built on the sent-back head is known to be newer; any other may be a rebase of it.
  return entry.source || within(sent.head, entry.head) ? true : undefined;
}

/** Whether the card was sent back and nothing merged or accepted since is known to be newer than the sent-back head. */
export function sentBackUnanswered(hive: HiveManager, before: HiveTask, after: HiveTask): boolean {
  const sent = before.sentBackHead;
  if (!sent || claudeAnsweredSendBack(before)) return false;
  // Lime's yes to merging the very head, given after it was sent back, is newer than the send-back.
  const yes = before.limeApproval;
  if (yes?.head === sent.head && Date.parse(yes.answeredAt) > Date.parse(sent.at)) return false;
  let unknown: string | undefined;
  const entries = new Map([...acceptedHeads(before), ...acceptedHeads(after)].map((e) => [`${e.head} ${e.source ?? ''} ${e.repo ?? ''}`, e]));
  for (const entry of entries.values()) {
    const answers = answersSendBack(hive, before, sent, entry);
    if (answers) return false;
    if (answers === undefined) unknown ??= entry.head;
  }
  if (unknown && firstTime(hive, [before.id, 'answer-unknown', sent.at, unknown])) {
    hive.appendLog({ kind: 'send-back-answer-unknown', id: before.id, head: unknown, sentBackHead: sent.head, sentBackAt: sent.at });
  }
  return true;
}

export type SentBackWorkKind = 'review-open' | 'review-send-back' | 'review-accept' | 'review-boss-ask' | 'held-ask' | 'approved-run' | 'landed-findings' | 'merge-review';

export interface QueuedWork {
  cardId: string;
  head?: string;
  /** The tip `head` was rebased from. */
  headFrom?: string;
  dir?: string;
  /** sendBackMark when the work was queued; without it only the head decides. */
  mark?: string;
}

/** Review steps go on at a head sent back with no code change: that head is what the next review judges. The merge kinds
 *  stay dropped, since an accept from before the send-back must not land it. */
const REVIEW_KINDS: ReadonlySet<SentBackWorkKind> = new Set<SentBackWorkKind>(['review-open', 'review-send-back', 'review-accept', 'review-boss-ask']);

const logged = new WeakMap<HiveManager, Set<string>>();

/** True the first time this hive sees `key`, so a check that runs again logs one row. */
function firstTime(hive: HiveManager, key: readonly string[]): boolean {
  const seen = logged.get(hive) ?? new Set<string>();
  logged.set(hive, seen);
  const id = key.join('\0');
  if (seen.has(id)) return false;
  seen.add(id);
  return true;
}

/** True (with one log row per send-back and kind) when the card was sent back for this work, so it must go no further.
 *  A head newer than the sent-back one is never dropped. */
export function dropSentBackWork(hive: HiveManager, what: SentBackWorkKind, work: QueuedWork): boolean {
  const card = hive.cardRecord(work.cardId) as HiveTask | null;
  // A merge:false card has no commits to tell a fixed result from a rejected one.
  if (!card || card.merge === false) return false;
  const now = sendBackMark(card);
  if (work.mark === now) return false;
  if (what === 'review-open' && claudeMovedSinceSendBack(card)) return false;
  const sent = card.sentBackHead;
  // An accept cleared the head and nothing was sent back after it: the marks differ only by the cleared time.
  if (!sent && work.mark?.split(':')[0] === String(card.sendBacks ?? 0)) return false;
  // A marked piece that gets here was queued before this send-back, so it stays dropped: an earlier verdict is no new one.
  if (sent?.noCodeChange && work.mark === undefined && work.head === sent.head && REVIEW_KINDS.has(what)) return false;
  const since = work.mark !== undefined;
  // Sent back after the work was queued with no head on record for it: nothing shows the work is newer.
  const unrecorded = since && (!work.head || !sent || work.mark?.slice(work.mark.indexOf(':') + 1) === sent.at);
  const covered = [work.head, work.headFrom].some((h) => !!h && coversSentBack(hive, card, h, work.dir));
  if (!unrecorded && !covered) return false;
  if (firstTime(hive, [card.id, what, now])) {
    hive.appendLog({ kind: 'sent-back-work-dropped', id: card.id, what, head: work.head ?? null, sentBackHead: sent?.head ?? null, sentBackAt: sent?.at ?? null, by: sent?.by ?? null, reason: covered ? 'this head was sent back' : 'sent back after this work was queued, with no head on record' });
  }
  return true;
}
