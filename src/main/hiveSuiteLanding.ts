// HiveManager: suite-lane landing waits, batch review holds, queue places and saved-green head rows (card 931).
// A done a batch gate accepted merges on that verdict: the next job does not read the target until the previous done's
// merge has landed or been declined, a covered done that misses its verdict says why, and a green done accepted by its
// reviewer at the same head merges on its saved green evidence instead of running a second suite from the back of the queue.
import { existsSync } from 'node:fs';
import { cardOwner } from '../shared/settleHandoff';
import { join } from 'node:path';
import type { HiveManager } from './hive';
import { CAMP_SUITE_SEQ_KEPT, type HiveTask } from './hiveTypes';
import { defaultGit, type QueuedCampSuite } from './harnessFfMerge';
import { chainGtCandidate, gtTreeOf } from './gtMergeSuite';
import { GitReadPending } from './asyncGitReads';
import { sweepReviewJobs } from './reviewJobs';

export type SuiteLandingOutcome = 'merged' | 'declined' | 'failed' | 'held-for-boss' | 'reviewer' | 'review-deferred' | 'review-pending' | 'requeued' | 'gate-held' | 'gate-dropped' | 'infra-unknown' | 'file-gone';
export interface SuiteLandingCtx { gtLane: boolean; repo: string; target: string; branch: string; cardId?: string; head: string }
/** The clock the lane waits and review holds arm their bounds on; tests inject a manual one. */
export interface LandingTimers { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
export const realLandingTimers: LandingTimers = {
  set(fn, ms) { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clear(handle) { clearTimeout(handle as ReturnType<typeof setTimeout>); },
};
export interface SuiteLandingWaitEntry { ctx: SuiteLandingCtx; resolve: () => void; timer: unknown; token: number }
export interface BatchReviewHold { cardId: string; branch: string; head: string; repo: string; gtLane: boolean; resolve: () => void; timer: unknown; token: number }
export interface BatchExpect { tip: string; base: string; priorTips: string[]; batch: number; accepted: boolean }
/** A suite-green.json row keyed repo, base and branch head: the green a replay at the same head on the same target reuses. */
export interface GreenHeadRow { line: string; at: string; candidate: string; branch: string; cardId?: string; assignee?: string; tier?: string; ranOn?: GreenRun }
/** The base, candidate and line of the gate run behind a green that was carried to a later target (gtGreenCarry.ts). */
export interface GreenRun { base: string; candidate: string; line: string }
/** The card state a done's queue state was recorded under; a change drops the state on the routeOnce sweep. */
export interface QueuedBranchCard { cardId: string; branch: string; repo: string; target: string; assignee?: string; tier: string; inReview?: boolean }

/** Outcomes that end the done: its queue place, head rows and batch expectation go. */
const TERMINAL: ReadonlySet<SuiteLandingOutcome> = new Set(['merged', 'declined', 'failed', 'held-for-boss', 'gate-dropped', 'file-gone']);

const tierOf = (card: HiveTask | null | undefined): string => (card?.escalation ? JSON.stringify(card.escalation) : '');
const laneName = (gtLane: boolean): 'gt' | 'camp' => (gtLane ? 'gt' : 'camp');
export const isHeadRow = (v: unknown): v is GreenHeadRow => !!v && typeof v === 'object' && typeof (v as GreenHeadRow).candidate === 'string' && typeof (v as GreenHeadRow).branch === 'string';

/** How stale a review hold's branch-head read may be on the routeOnce sweep. */
const REVIEW_HOLD_HEAD_READ_MS = 15_000;

/** True when a replayed done's branch has saved-green head rows: a file read, no git, so the router may ask. */
export function hasSavedGreenHeadRows(hive: HiveManager, plan: QueuedCampSuite, cardId: string | undefined): boolean {
  const rows = hive.loadSavedGreenSuites() as Record<string, unknown>;
  return Object.entries(rows).some(([key, v]) => isHeadRow(v) && v.branch === plan.branch && key.startsWith(`${plan.repo}\0`) && (!cardId || !v.cardId || v.cardId === cardId));
}

function gitOf(hive: HiveManager): typeof defaultGit { return hive.ffMergeDeps?.git ?? defaultGit; }
export function tipOf(hive: HiveManager, repo: string, ref: string): string {
  const r = gitOf(hive)(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${ref}^{commit}`]);
  return r.status === 0 ? r.stdout.trim() : '';
}

/** The branch ref a suite job left: untouched when it rebased in scratch (rebasedFrom), else moved to its candidate. */
export const branchTipAfterJob = (evidence: { candidate: string; rebasedFrom?: string }): string => evidence.rebasedFrom ?? evidence.candidate;

/** The landing wait of one done whose suite result is routing: the lane's next job reads the target only after it settles.
 *  The head comes from the job's evidence: the queued head predates the job's own rebase. */
export function suiteLandingWait(this: HiveManager, full: string, input: Omit<SuiteLandingCtx, 'head'> & { evidence: { candidate: string; rebasedFrom?: string } }): Promise<void> {
  const { evidence, ...rest } = input;
  const ctx: SuiteLandingCtx = { ...rest, head: branchTipAfterJob(evidence) };
  const old = this.suiteLandingWaits.get(full);
  if (old) { this.landingTimers.clear(old.timer); this.suiteLandingWaits.delete(full); old.resolve(); }
  this.suiteLandingCtx.set(full, ctx);
  const token = ++this.suiteLandingToken;
  return new Promise<void>((resolve) => {
    const timer = this.landingTimers.set(() => {
      if (this.suiteLandingWaits.get(full)?.token !== token) return;
      this.suiteLandingWaits.delete(full);
      this.appendLog({ kind: 'suite-lane-hold-expired', full, branch: ctx.branch });
      resolve();
    }, this.campSuiteJobBoundMs);
    this.suiteLandingWaits.set(full, { ctx, resolve, timer, token });
  });
}

/** The done's routing answered: release (or move to a review hold) its lane wait, and keep or drop its queue state. */
/** `newHead`: the head a re-queue's next job tests (its instruction's candidate); the router path runs no git (card 3045). */
export function settleSuiteLanding(this: HiveManager, full: string, outcome: SuiteLandingOutcome, newHead?: string): void {
  const wait = this.suiteLandingWaits.get(full);
  const ctx = wait?.ctx ?? this.suiteLandingCtx.get(full);
  if (wait) { this.landingTimers.clear(wait.timer); this.suiteLandingWaits.delete(full); }
  const review = outcome === 'reviewer' || outcome === 'review-deferred';
  if (ctx) {
    if (TERMINAL.has(outcome)) {
      this.suiteLandingCtx.delete(full);
      this.clearBranchQueueState(ctx.branch, ctx.cardId, outcome, { repo: ctx.repo, target: ctx.target, lane: ctx.gtLane });
    } else if (outcome === 'review-pending') {
      // The gate passed and the pre-merge review runs: the queue state stays until it lands or declines (settleReviewedLanding).
    } else if (review && ctx.cardId) {
      const tracked = this.queuedBranchCards.get(`${ctx.cardId}\0${ctx.branch}`);
      if (tracked) tracked.inReview = true;
    } else {
      // Re-queued: the job may have rebased the branch, so its queue place follows the head the next job tests.
      // Gate-held and infra retries name no new head and keep the recorded one.
      const seqKey = `${ctx.repo}\0${ctx.target}\0${ctx.branch}`;
      const seq = this.campSuiteSeqByBranch.get(seqKey);
      const tip = seq && seq.cardId === ctx.cardId ? newHead ?? '' : '';
      if (seq && tip && tip !== seq.head) {
        // The batch expectation follows the job's own rebase too: only a worker's new head reads as head-moved.
        const expected = this.gtBatchExpect.get(`${laneName(ctx.gtLane)}\0${ctx.repo}\0${ctx.branch}`);
        if (expected?.tip === seq.head) expected.tip = tip;
        seq.head = tip;
      }
    }
  }
  if (!wait) return;
  if (review && ctx?.cardId && (this.batchLandingOrder.get(ctx.gtLane)?.length ?? 0) > 0) {
    // The dones its batch covered assume it lands first: hold the lane for its review round instead of letting them miss.
    holdForReview.call(this, ctx, wait.resolve);
    return;
  }
  wait.resolve();
}

function holdForReview(this: HiveManager, ctx: SuiteLandingCtx, resolve: () => void): void {
  const key = `${ctx.cardId}\0${ctx.branch}`;
  if (this.batchReviewHolds.has(key)) this.releaseReviewHold(key, 'superseded');
  const token = ++this.suiteLandingToken;
  const timer = this.landingTimers.set(() => {
    const hold = this.batchReviewHolds.get(key);
    if (hold?.token !== token) return;
    this.batchReviewHolds.delete(key);
    this.appendLog({ kind: 'suite-lane-review-hold-expired', id: ctx.cardId, branch: ctx.branch });
    resolve();
  }, this.batchReviewHoldMs);
  this.batchReviewHolds.set(key, { cardId: ctx.cardId as string, branch: ctx.branch, head: ctx.head, repo: ctx.repo, gtLane: ctx.gtLane, resolve, timer, token });
  this.appendLog({ kind: 'suite-lane-review-hold', id: ctx.cardId, branch: ctx.branch, head: ctx.head });
}

export function releaseReviewHold(this: HiveManager, key: string, reason: string): void {
  const hold = this.batchReviewHolds.get(key);
  if (!hold) return;
  this.landingTimers.clear(hold.timer);
  this.batchReviewHolds.delete(key);
  this.appendLog({ kind: 'suite-lane-review-hold-released', id: hold.cardId, branch: hold.branch, reason });
  hold.resolve();
}

/** Drops a branch's queue place, saved-green head rows and batch expectation (both lanes unless scoped), and its review hold. */
export function clearBranchQueueState(this: HiveManager, branch: string, cardId: string | undefined, reason: string, scope?: { repo?: string; target?: string; lane?: boolean }): void {
  let dropped = false;
  for (const [key, v] of [...this.campSuiteSeqByBranch]) {
    const [repo, target, b] = key.split('\0');
    if (b !== branch || (cardId && v.cardId !== cardId) || (scope?.repo && repo !== scope.repo) || (scope?.target && target !== scope.target)) continue;
    this.campSuiteSeqByBranch.delete(key);
    dropped = true;
  }
  const rows = this.loadSavedGreenSuites() as Record<string, unknown>;
  const gone = Object.entries(rows).filter(([key, v]) => isHeadRow(v) && v.branch === branch && (!cardId || !v.cardId || v.cardId === cardId) && (!scope?.repo || key.startsWith(`${scope.repo}\0`)));
  if (gone.length) {
    const kept = Object.fromEntries(Object.entries(rows).filter(([key]) => !gone.some(([k]) => k === key)));
    this.savedGreenSuites = kept as Record<string, { line: string; at: string }>;
    const file = this.savedGreenSuitesFile();
    if (file) try { this.atomicWriteJson(file, kept); } catch (e) { this.appendLog({ kind: 'suite-green-save-failed', file, reason: String(e) }); }
    dropped = true;
  }
  for (const key of [...this.gtBatchExpect.keys()]) {
    const [lane, repo, b] = key.split('\0');
    if (b !== branch || (scope?.repo && repo !== scope.repo) || (scope?.lane !== undefined && lane !== laneName(scope.lane))) continue;
    this.gtBatchExpect.delete(key);
    dropped = true;
  }
  if (cardId) {
    const key = `${cardId}\0${branch}`;
    if (this.batchReviewHolds.has(key)) { this.releaseReviewHold(key, reason); dropped = true; }
    this.queuedBranchCards.delete(key);
  }
  if (dropped) this.appendLog({ kind: 'suite-queue-state-dropped', branch, card: cardId ?? null, reason });
}

/** Records a queued done: its queue place (kept for the same card at the same head, or a replay), the card state the sweep
 *  compares, and releases the card's review hold on this branch. Returns the place, which suite-queued logs as `position`. */
export function noteSuiteQueued(this: HiveManager, plan: QueuedCampSuite, cardId: string | undefined, replay: boolean): number {
  const gtLane = plan.kind === 'GT';
  const key = `${plan.repo}\0${plan.target}\0${plan.branch}`;
  const prev = this.campSuiteSeqByBranch.get(key);
  const reuse = !!prev && prev.cardId === cardId && (prev.head === plan.candidate || replay);
  const seq = reuse ? (prev as { seq: number }).seq : ++this.campSuiteSeq;
  this.campSuiteSeqByBranch.delete(key);
  this.campSuiteSeqByBranch.set(key, { seq, cardId, head: plan.candidate });
  while (this.campSuiteSeqByBranch.size > CAMP_SUITE_SEQ_KEPT) this.campSuiteSeqByBranch.delete(this.campSuiteSeqByBranch.keys().next().value as string);
  const order = this.batchLandingOrder.get(gtLane);
  // A batch member coming back (re-queue, review replay) lands before the dones whose verdicts assume it landed first.
  if (reuse && order?.length && !order.includes(plan.branch)) order.unshift(plan.branch);
  if (cardId) {
    const card = this.cardRecord(cardId) as HiveTask | null;
    const cardKey = `${cardId}\0${plan.branch}`;
    if (card && card.status !== 'done') {
      const was = this.queuedBranchCards.get(cardKey);
      this.queuedBranchCards.set(cardKey, { cardId, branch: plan.branch, repo: plan.repo, target: plan.target, assignee: cardOwner(card) || undefined, tier: tierOf(card), ...(was?.inReview ? { inReview: true } : {}) });
    }
    if (this.batchReviewHolds.has(cardKey)) {
      const lane = this.batchLandingOrder.get(gtLane) ?? [];
      if (!lane.includes(plan.branch)) lane.unshift(plan.branch);
      this.batchLandingOrder.set(gtLane, lane);
      this.releaseReviewHold(cardKey, replay ? 'replay' : 'requeued');
    }
  }
  return seq;
}

/** The saved green of a replayed done at the head and target it was tested on, or why it cannot be used (logged). */
export function savedGreenHead(this: HiveManager, plan: QueuedCampSuite, cardId: string | undefined): { row: GreenHeadRow; base: string; head: string } | { skipped: string } | undefined {
  const rows = this.loadSavedGreenSuites() as Record<string, unknown>;
  const mine = Object.entries(rows).filter(([key, v]) => isHeadRow(v) && v.branch === plan.branch && key.startsWith(`${plan.repo}\0`) && (!cardId || !v.cardId || v.cardId === cardId));
  if (!mine.length) return undefined;
  const git = gitOf(this);
  const head = tipOf(this, plan.repo, plan.branch) || plan.candidate;
  const base = tipOf(this, plan.repo, plan.target);
  const row = rows[`${plan.repo}\0${base}\0${head}`];
  let reason: string | undefined;
  if (!mine.some(([key]) => key.endsWith(`\0${head}`))) reason = 'head-moved';
  else if (!isHeadRow(row)) reason = 'target-moved';
  else if (git(plan.repo, ['cat-file', '-e', `${row.candidate}^{commit}`]).status !== 0) reason = 'candidate-missing';
  else {
    const tree = gtTreeOf(plan.repo, row.candidate, git);
    const landed = chainGtCandidate(plan.repo, base, [head], git);
    if (!tree || !rows[`${plan.repo}\0${base}\0${tree}`] || landed?.tree !== tree) reason = 'tree-mismatch';
  }
  if (reason || !isHeadRow(row)) {
    this.appendLog({ kind: 'suite-green-head-skipped', branch: plan.branch, reason: reason ?? 'target-moved', ...(cardId ? { id: cardId } : {}) });
    return { skipped: reason ?? 'target-moved' };
  }
  return { row, base, head };
}

/** The suite-green.json row for a green done's head: written beside the tree-keyed row, evicted with it. */
export function greenHeadRow(this: HiveManager, evidence: { repo: string; base: string; candidate: string; rebasedFrom?: string }, branch: string, cardId: string | undefined, line: string): [string, GreenHeadRow] {
  const card = cardId ? this.cardRecord(cardId) as HiveTask | null : null;
  const head = branchTipAfterJob(evidence);
  return [`${evidence.repo}\0${evidence.base}\0${head}`, { line, at: new Date().toISOString(), candidate: evidence.candidate, branch, ...(cardId ? { cardId } : {}), ...(card && cardOwner(card) ? { assignee: cardOwner(card) } : {}), tier: tierOf(card) }];
}

/** Why a done its batch covered missed its cached verdict: head-moved, head-not-merged, base-moved or tree-mismatch. */
export function batchVerdictMissReason(this: HiveManager, repo: string, target: string, branch: string, expected: BatchExpect, headBefore?: string): string {
  const git = gitOf(this);
  if ((headBefore || tipOf(this, repo, branch)) !== expected.tip) return 'head-moved';
  const targetTip = tipOf(this, repo, target);
  const targetTree = targetTip ? gtTreeOf(repo, targetTip, git) : null;
  const want = chainGtCandidate(repo, expected.base, expected.priorTips, git);
  if (!targetTree || want?.tree !== targetTree) {
    const unmerged = !targetTree || expected.priorTips.some((tip) => chainGtCandidate(repo, targetTip, [tip], git)?.tree !== targetTree);
    return unmerged ? 'head-not-merged' : 'base-moved';
  }
  return 'tree-mismatch';
}

/** End of routeOnce: ends review jobs whose card moved on, settles waits whose done file vanished, drops the queue state
 *  of closed, reassigned or escalated cards and of closed review rounds with no accept replay, and releases review holds
 *  whose head moved. */
export function sweepSuiteQueueState(this: HiveManager): void {
  // First: this pass returns early when no queue state is tracked, and a review job can outlive its queue state.
  sweepReviewJobs(this);
  // A done set aside only for its symptom-check head read comes back on the replay pass: its landing still holds the lane.
  this.loadPieceHeldDones();
  const readHeld = new Set([...this.pieceHeldDones.values()].filter((h) => h.readPending).map((h) => h.full));
  for (const full of [...this.suiteLandingWaits.keys()]) if (!existsSync(full) && !readHeld.has(full)) this.settleSuiteLanding(full, 'file-gone');
  for (const full of [...this.suiteHeldReleases.keys()]) if (!existsSync(full) && !readHeld.has(full)) this.suiteHeldReleases.delete(full);
  const rows = this.root() ? this.loadSavedGreenSuites() : {};
  const headRows = Object.values(rows as Record<string, unknown>).filter(isHeadRow).filter((v) => v.cardId);
  if (!this.queuedBranchCards.size && !this.batchReviewHolds.size && !headRows.length) return;
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  const byId = new Map(ledger.filter((t) => t && t.id).map((t) => [t.id, t]));
  const tracked = new Map<string, QueuedBranchCard>(this.queuedBranchCards);
  for (const v of headRows) {
    const key = `${v.cardId}\0${v.branch}`;
    if (!tracked.has(key)) tracked.set(key, { cardId: v.cardId as string, branch: v.branch, repo: '', target: '', assignee: v.assignee, tier: v.tier ?? '' });
  }
  for (const [key, t] of tracked) {
    const card = byId.get(t.cardId);
    let reason: string | undefined = !card || card.status === 'done' ? 'closed' : (cardOwner(card) || undefined) !== t.assignee ? 'reassigned' : tierOf(card) !== t.tier ? 'escalated' : undefined;
    if (!reason && card && (t.inReview || this.batchReviewHolds.has(key))) {
      const reviews = ledger.filter((r) => r?.reviewOf?.card === t.cardId);
      const accepted = !!card.reviewPassed || this.replayedReviewDones.has(t.cardId) || (!!cardOwner(card) && !!this.root() && existsSync(join(this.root() as string, 'agents', cardOwner(card), 'outbox', `review-accepted-${t.cardId}.json`)));
      if (reviews.length && reviews.every((r) => r.status === 'done') && !accepted) reason = 'review-closed';
    }
    if (reason) this.clearBranchQueueState(t.branch, t.cardId, reason);
  }
  // The sweep runs on every routeOnce: branch heads come from async reads (card 3045), a read in flight answers on a later pass.
  const notBefore = Date.now() - REVIEW_HOLD_HEAD_READ_MS;
  for (const [key, hold] of [...this.batchReviewHolds]) {
    let tip = '';
    try {
      const r = this.gitReads.read(hold.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${hold.branch}^{commit}`], notBefore, false);
      tip = r.status === 0 ? r.stdout.trim() : '';
    } catch (e) {
      if (!(e instanceof GitReadPending)) throw e;
    }
    if (tip && tip !== hold.head) this.releaseReviewHold(key, 'head-moved');
  }
}

/**
 * A routed suite result with no reviewer or decline answer, read from state (card 796): failed when red; review-pending
 * while a pre-merge review of the branch is in flight; merged only when the candidate is on the target; declined otherwise.
 */
export function suiteLandingOutcome(hive: HiveManager, full: string, evidence: { repo: string; candidate: string; rebaseFailure?: string; result?: { ok: boolean } }, answered?: HiveManager['presetFfResult']): SuiteLandingOutcome {
  if (('rebaseFailure' in evidence && evidence.rebaseFailure !== undefined) || !evidence.result?.ok) return 'failed';
  const ctx = hive.suiteLandingCtx.get(full);
  if (ctx && hive.preMergeInFlight.has(`${ctx.repo}\0${ctx.branch}`)) return 'review-pending';
  // The merge child already answered from its own git: no git on the router path (card 3045). Only an in-place eval reads git here.
  if (answered) return answered.result?.ok && answered.result.onTarget ? 'merged' : 'declined';
  const onTarget = !!ctx && gitOf(hive)(evidence.repo, ['merge-base', '--is-ancestor', evidence.candidate, `refs/heads/${ctx.target}`]).status === 0;
  return onTarget ? 'merged' : 'declined';
}

/** The pre-merge review of a gate-passed candidate ended: log the true landing, 'merged' only when it is on the target (card 796). */
export function settleReviewedLanding(this: HiveManager, result: { repo: string; branch: string; head: string; target: string; cardId?: string }, landedHead?: string): void {
  for (const [full, ctx] of [...this.suiteLandingCtx]) {
    if (ctx.branch !== result.branch || ctx.repo !== result.repo || (result.cardId && ctx.cardId !== result.cardId)) continue;
    const onTarget = gitOf(this)(result.repo, ['merge-base', '--is-ancestor', landedHead ?? result.head, `refs/heads/${result.target}`]).status === 0;
    this.suiteLandingCtx.delete(full);
    this.clearBranchQueueState(ctx.branch, ctx.cardId, onTarget ? 'merged' : 'declined', { repo: ctx.repo, target: ctx.target, lane: ctx.gtLane });
  }
}
