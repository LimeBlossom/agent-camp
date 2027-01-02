// Why a worker's done will be refused. The router's early drop of a done waiting on a suite and the refusals
// themselves share these, so the two cannot disagree.
import { cardOwner, replayAuthor } from '../shared/settleHandoff';
import { evidenceSupplied } from './limeFailedAsk';
import { cardsRequeuedFrom, doneBranchClaims, doneTypedCardId, mentionsCardId, resolveDoneCardCached } from './doneCard';
import { isBossMailTarget } from './bossMail';
import { REVIEW_ACCEPTED_FILE, type HiveMessage, type HiveTask } from './hiveTypes';
import { claudeMovedSinceSendBack } from './sentBackWork';
import type { HiveManager } from './hive';

export type DeadDoneReason = 'review-replay-moot' | 'review-replay-superseded' | 'done-refused-requeued' | 'done-refused-sent-back';

/** Whether a harness replay of an accepted done still has a card to close. */
export function staleReplayOf(card: HiveTask | undefined, sender: string): 'review-replay-moot' | 'review-replay-superseded' | undefined {
  if (!card || card.status === 'done' || card.askHold) return 'review-replay-moot';
  return replayAuthor(card) !== sender ? 'review-replay-superseded' : undefined;
}

export function isReviewReplayFile(file: string, cardId: string | undefined): boolean {
  return !!cardId && REVIEW_ACCEPTED_FILE.test(file) && file.startsWith(`review-accepted-${cardId}`);
}

/** The pool card a send-back took from this sender, when the done is for it. */
export function requeuedCardOfDone(tasks: HiveTask[], sender: string, msg: HiveMessage): HiveTask | undefined {
  if (msg.act !== 'done') return undefined;
  const typed = doneTypedCardId(msg);
  const subject = typeof msg.subject === 'string' ? msg.subject : '';
  return (cardsRequeuedFrom(tasks, sender) as readonly unknown[] as readonly HiveTask[]).find((t) => cardOwner(t) !== sender && t.status !== 'done'
    && (typed !== undefined ? t.id === typed : mentionsCardId(subject, t.id)));
}

/** A done to the Boss that cites no commit past the head its card was sent back at, and no new ~/.claude files, unless
 *  the send-back asked for no code change. Reads git. */
export function sentBackDone(hive: HiveManager, msg: HiveMessage, writtenAtMs: number): { card: HiveTask; sent: NonNullable<HiveTask['sentBackHead']>; head: string } | undefined {
  const sender = msg.from;
  const reg = hive.registry();
  if (sender === reg.godId || reg.agents[sender]?.isGod || msg.act !== 'done') return undefined;
  hive.openLedgerBatch();
  if (typeof msg.to !== 'string' || !isBossMailTarget(msg.to, reg.godId ?? 'god')) return undefined;
  const r = resolveDoneCardCached(sender, msg as Parameters<typeof resolveDoneCardCached>[1], hive.ledgerBatch?.tasks ?? [], hive.wakeCardsForDone(sender, msg, writtenAtMs));
  const card = r.card as unknown as HiveTask | undefined;
  const sent = card?.sentBackHead;
  if (!card || !sent || card.merge === false || card.status === 'done' || claudeMovedSinceSendBack(card)) return undefined;
  // A card with no testsReady/approveAction worktree still has its branch: find its worktree (or the repo) from that.
  const recorded = card.testsReady?.worktree ?? (card.approveAction as { worktree?: unknown } | undefined)?.worktree;
  const info = typeof recorded === 'string' ? {} : hive.reviewMergeInfo(card, msg);
  // Card 596: a failed merge ask spent its action. It still names the failed branch, unless the done names another one.
  const spent = typeof recorded !== 'string' && !info.head && sent.by === 'lime' ? card.spentApproveAction : undefined;
  if (spent) {
    const claims = doneBranchClaims(msg);
    const tip = claims.length && !claims.includes(spent.branch) ? undefined : hive.worktreeHead(spent.worktree, spent.branch);
    return tip && hive.headAtOrBefore(spent.worktree, tip, sent.head) && !evidenceSupplied(card, tip) ? { card, sent, head: tip } : undefined;
  }
  const worktree = typeof recorded === 'string' ? recorded : info.worktree ?? info.repo;
  if (!worktree) return undefined;
  const recordedBranch = card.testsReady?.branch ?? (card.approveAction as { branch?: unknown } | undefined)?.branch;
  const head = typeof recorded === 'string' ? hive.worktreeHead(worktree, typeof recordedBranch === 'string' ? recordedBranch : undefined) : info.head ?? hive.worktreeHead(worktree);
  // A done written before the send-back answers nothing it asked, so only a later one may stay at the head.
  if (sent.noCodeChange && head === sent.head && writtenAtMs > Date.parse(sent.at)) return undefined;
  if (!head || !hive.headAtOrBefore(worktree, head, sent.head) || evidenceSupplied(card, head)) return undefined;
  return { card, sent, head };
}

/** For a done waiting on its suite: why it is already dead. undefined keeps it queued, which is also the answer
 *  whenever the file, the ledger or a git read cannot decide. */
export function waitingDoneDead(hive: HiveManager, from: string, file: string, full: string): { reason: DeadDoneReason; card: string } | undefined {
  try {
    const writtenAtMs = hive.store.stat(full)?.mtimeMs ?? Date.now();
    const msg = hive.normalize(JSON.parse(hive.store.readText(full)) as Partial<HiveMessage>, from);
    msg.from = from;
    if (msg.act !== 'done') return undefined;
    hive.openLedgerBatch();
    if (!hive.ledgerBatch) return undefined;
    const tasks = hive.ledgerBatch.tasks as HiveTask[];
    if (isReviewReplayFile(file, msg.cardId)) {
      const stale = staleReplayOf(tasks.find((t) => t?.id === msg.cardId), from);
      if (stale) return { reason: stale, card: msg.cardId as string };
      msg.replay = true;
    }
    const requeued = requeuedCardOfDone(tasks, from, msg);
    if (requeued) return { reason: 'done-refused-requeued', card: requeued.id };
    let sentBack: ReturnType<typeof sentBackDone>;
    if (hive.gitPends(writtenAtMs, () => { sentBack = sentBackDone(hive, msg, writtenAtMs); })) return undefined;
    return sentBack ? { reason: 'done-refused-sent-back', card: sentBack.card.id } : undefined;
  } catch {
    return undefined;
  }
}
