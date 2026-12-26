// Review comes before the merge queue: a done is queued for the merge suite only once its commits are reviewed.
// queueCampSuite takes a ClearedCampSuite, and only clearForQueue and clearForBossClose make one, so queueing
// unreviewed work does not compile.
import { raceRunDeadline } from './suiteLaneRuns';
import { patchKeyOf, type QueuedCampSuite } from './harnessFfMerge';
import type { HiveManager } from './hive';
import type { HiveMessage } from './hiveTypes';
import { type ReviewJob, type ReviewStop, startReviewJob } from './reviewJobs';

/** Why a plan may queue: the reviewer accepted it at its tip, a done with no reviewer card passed the merge review,
 *  the Boss closed the card, or this Camp runs no merge review. */
export type QueueClearance = 'reviewer' | 'merge-review' | 'boss-close' | 'no-merge-reviewer';
declare const CLEARED: unique symbol;
export type ClearedCampSuite = QueuedCampSuite & { readonly cleared: QueueClearance; readonly [CLEARED]: true };

export interface QueueReviewWaiter { full: string; finish: () => void }
export interface QueueReview { abandoned: ReviewStop; job?: ReviewJob; closedByBoss?: boolean; waiter?: QueueReviewWaiter }

const MERGE_REVIEWED_KEPT = 500;

const branchKey = (p: { repo: string; branch: string }): string => `${p.repo}\0${p.branch}`;
const cleared = (plan: QueuedCampSuite, by: QueueClearance): ClearedCampSuite => ({ ...plan, cleared: by }) as ClearedCampSuite;

/** The plan as the queue accepts it, or null while its commits still need a review. */
export function clearForQueue(this: HiveManager, plan: QueuedCampSuite, cardId: string | undefined, reviewBound: boolean): ClearedCampSuite | null {
  if (this.reviewerPassedAtTip(cardId)) return cleared(plan, 'reviewer');
  if (reviewBound) return null;
  if (!this.mergeReviewer) return cleared(plan, 'no-merge-reviewer');
  return this.mergeReviewed.get(branchKey(plan))?.head === plan.candidate ? cleared(plan, 'merge-review') : null;
}

/** The Boss reviewed the work it closes: a review still running for the branch no longer decides anything and its
 *  waiting done ends. Blocking findings it still returns go to the Boss. */
export function clearForBossClose(this: HiveManager, plan: QueuedCampSuite): ClearedCampSuite {
  const review = this.queueReviews.get(branchKey(plan));
  if (review) {
    review.abandoned.value = true;
    review.closedByBoss = true;
    this.queueReviews.delete(branchKey(plan));
    review.job?.end('closed');
    endWaiter(review);
  }
  return cleared(plan, 'boss-close');
}

/** True when the merge review passed these commits: the same head, or a rebase of it carrying the same patches. */
export function mergeReviewedAt(this: HiveManager, p: { repo: string; branch: string; target: string }, head: string): boolean {
  const mark = this.mergeReviewed.get(branchKey(p));
  if (!mark) return false;
  return mark.head === head || (!!mark.patch && mark.patch === patchKeyOf(p.repo, head, p.target, this.ffMergeDeps?.git));
}

function endWaiter(review: QueueReview): void {
  const waiter = review.waiter;
  review.waiter = undefined;
  waiter?.finish();
}

/** Reviews a done outside the suite lane. 'ended': the done is finished here and the review opens the reviewer's card
 *  or sends it back. 'waiting': the done stays in the outbox (a restart reviews it again) and queues once it passes. */
export function reviewBeforeQueue(this: HiveManager, plan: QueuedCampSuite, done: { msg: HiveMessage; cardId?: string; reviewBound: boolean; waiter: QueueReviewWaiter }): 'ended' | 'waiting' {
  const { msg, cardId, reviewBound } = done;
  const key = branchKey(plan);
  const initial = { repo: plan.repo, branch: plan.branch, head: plan.candidate, target: plan.target, testLine: '', ...(cardId ? { cardId } : {}), ...(plan.worktree ? { worktree: plan.worktree } : {}) };
  const openCard = (note?: string): void => { this.openReviewCard(cardId as string, { ...this.reviewInfoOf(initial, { from: msg.from, subject: msg.subject, body: msg.body }), done: this.storedDone(msg), ...(note ? { note } : {}) }); };
  if (!this.mergeReviewer) { openCard(); return 'ended'; }
  const running = this.queueReviews.get(key);
  if (running) {
    // The running review re-reads the branch tip before it ends, so it covers this done's commits too.
    this.appendLog({ kind: 'queue-review-inflight', branch: plan.branch, card: cardId ?? null });
    if (reviewBound || !running.waiter || this.store.exists(running.waiter.full)) return 'ended';
    running.waiter = done.waiter;
    return 'waiting';
  }
  const review: QueueReview = { abandoned: { value: false }, ...(reviewBound ? {} : { waiter: done.waiter }) };
  this.queueReviews.set(key, review);
  const root = this.root();
  const godId = this.registry().godId ?? 'god';
  const roster = Object.entries(this.registry().agents).map(([id, a]) => ({ id, name: a.name }));
  const startedAt = Date.now();
  let outcome = 'ended';
  this.appendLog({ kind: 'queue-review-started', branch: plan.branch, target: plan.target, card: cardId ?? null, agentId: msg.from });
  const onClean = (head: string): void => {
    outcome = 'clean';
    this.mergeReviewed.delete(key);
    this.mergeReviewed.set(key, { head, patch: patchKeyOf(plan.repo, head, plan.target, this.ffMergeDeps?.git) });
    while (this.mergeReviewed.size > MERGE_REVIEWED_KEPT) this.mergeReviewed.delete(this.mergeReviewed.keys().next().value as string);
    const waiter = review.waiter;
    review.waiter = undefined;
    this.queueReviews.delete(key);
    if (!waiter) {
      // The card's review stamp went away while the review ran: it still needs its reviewer.
      const card = cardId ? this.cardRecord(cardId) : null;
      if (card && card.status !== 'done') openCard();
      return;
    }
    this.campSuiteOutbox.delete(waiter.full);
    this.ffEvals.delete(waiter.full);
    this.routeOnce();
  };
  const onAbandoned = (rev: { blocking: ReadonlyArray<{ text: string }> }): void => {
    if (!review.closedByBoss || !rev.blocking.length || this.root() !== root) return;
    const name = cardId ?? plan.branch;
    this.send({ to: godId, act: 'inform', subject: `${name}: closed during merge review, findings not sent back`, body: `You closed ${name} while its merge review ran. The review found ${rev.blocking.length} blocking finding(s) on ${plan.branch} @ ${plan.candidate.slice(0, 8)}: ${rev.blocking.map((f) => f.text).join('; ')}. Your close stands and its merge goes ahead.` }, 'harness');
  };
  const job = startReviewJob(this, { sender: msg.from, repo: plan.repo, head: plan.candidate, headFrom: plan.rebasedFrom, cardId, worktree: plan.worktree, stop: review.abandoned });
  review.job = job;
  const run = this.runPreMergeReviewAndFinish(msg.from, godId, msg, initial, this.readLedger() ?? [], roster, false, undefined, review.abandoned, {}, { onEnding: () => endWaiter(review), onClean, onAbandoned });
  void raceRunDeadline(this, Promise.race([run, job.ended]), this.campSuiteJobBoundMs, 'Merge review')
    .catch((error) => {
      if (review.abandoned.value || this.root() !== root) return;
      // Work that was sent back, reassigned or closed has no review or merge left to ask anyone for.
      const dead = job.dead();
      if (dead) {
        console.error('[review before queue]', error);
        return job.end(dead);
      }
      review.abandoned.value = true;
      const why = error instanceof Error ? error.message : String(error);
      outcome = /timed out after/.test(why) ? 'timeout' : 'crashed';
      if (outcome === 'crashed') console.error('[review before queue]', error);
      endWaiter(review);
      const sizeSkipped = this.revokeSizeSkip(cardId, 'review-unavailable');
      if (cardId && (reviewBound || sizeSkipped)) openCard('The merge review failed or timed out; review without its findings.');
      else this.holdForBoss(msg.from, godId, initial, `merge review ${outcome === 'timeout' ? 'timed out' : 'crashed'}; not merged`, `${why} for ${plan.branch}`);
    })
    .catch((error) => console.error('[review before queue] hold failed', error))
    .finally(() => {
      job.finish();
      if (this.queueReviews.get(key) === review) this.queueReviews.delete(key);
      this.appendLog({ kind: 'queue-review-finished', branch: plan.branch, target: plan.target, card: cardId ?? null, durationMs: Date.now() - startedAt, outcome: review.abandoned.value && outcome === 'ended' ? 'abandoned' : outcome, ...(job.reason ? { reason: job.reason } : {}) });
      if (this.root() !== root) return;
      const waiter = job.reason === 'sent-back' ? review.waiter : undefined;
      if (!waiter) return endWaiter(review);
      // finish() would hand the sent-back done to the Boss: the router reads it again and refuses it instead.
      review.waiter = undefined;
      this.campSuiteOutbox.delete(waiter.full);
      this.campSuiteRetries.delete(waiter.full);
      this.ffEvals.delete(waiter.full);
      this.clearVerifying(waiter.full);
      this.routeOnce();
    })
    .catch((error) => console.error('[review before queue] end failed', error));
  return reviewBound ? 'ended' : 'waiting';
}
