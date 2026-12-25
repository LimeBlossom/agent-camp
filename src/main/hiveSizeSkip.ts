// Card 1485: a small done (at most SIZE_SKIP_MAX_LINES changed lines in SIZE_SKIP_MAX_FILES files, no new file) merges
// with no Code Reviewer card. The skip is measured per done and lives only in Hive.skippedDones, pinned to the measured
// head and sender, until the merge closes the card or a revoke drops it. Nothing is stored on the card, so a restart
// re-measures.

import { needsLimeApproval } from './harnessFfMerge';
import { branchOnlyRecorded } from './harnessFfMergeRepo';
import { owedFindingsOf } from './reviewVerdicts';
import { isSmallCard } from '../shared/smallLane';
import { mergeReviewStamp } from './mergeReviewStamp';
import { parseNumstat, sizeSkipCardRefusal, sizeSkipVerdict, type SizeDiff, type SizeSkipCtx } from '../shared/sizeSkip';
import type { HiveMessage, HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';

export interface SkippedDone { head: string; by: string; full?: string }
export type SizeSkipRead = (kind: 'merge-base' | 'diff', run: () => string | undefined) => string | undefined;
export interface SizeSkipDeps { read?: SizeSkipRead; afterMeasure?: (cardId: string, head: string) => void }

export function skippedDoneOf(this: HiveManager, cardId: string): { head: string; by: string } | undefined {
  const e = this.skippedDones.get(cardId);
  return e ? { head: e.head, by: e.by } : undefined;
}

export function setSizeSkipDeps(this: HiveManager, deps: SizeSkipDeps): void {
  this.sizeSkipDeps = deps;
}

/** Drops a live skip and logs why; true when there was one. Every revoke goes through here. */
export function revokeSizeSkip(this: HiveManager, cardId: string | undefined, reason: string): boolean {
  if (!cardId) return false;
  const e = this.skippedDones.get(cardId);
  if (!e) return false;
  this.skippedDones.delete(cardId);
  this.appendLog({ kind: 'review-skip-revoked', id: cardId, head: e.head, reason });
  return true;
}

export function sizeSkipCtx(this: HiveManager, card: HiveTask, sender: string): SizeSkipCtx {
  return { sender, limeApproval: needsLimeApproval(card as unknown as Record<string, unknown>), owed: owedFindingsOf(card).length, reviewWaitValid: this.validReviewWait(card) || this.reviewerLive(card.review?.by) };
}

type Measured = { repo: string; branch: string; head: string; diff: SizeDiff } | { fail: string };

/** The done's reviewed range, read inside the router's git scope (a read in flight throws GitReadPending). */
function measure(this: HiveManager, card: HiveTask, msg: HiveMessage): Measured {
  const info = this.reviewMergeInfo(card, msg);
  if (!info.repo || !info.branch || !info.head || !info.target) return { fail: 'the done names no branch to measure' };
  if (branchOnlyRecorded(card, msg, info.branch)) return { fail: 'only an earlier done names the branch' };
  const { repo, branch, head, target } = info;
  const read: SizeSkipRead = this.sizeSkipDeps.read ?? ((_k, run) => run());
  const base = read('merge-base', () => {
    const r = this.gitRead(repo, ['merge-base', target, head]);
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
  });
  if (!base) return { fail: 'the merge-base read failed' };
  const text = read('diff', () => {
    const r = this.gitRead(repo, ['diff', '--numstat', '--summary', '--no-renames', base, head]);
    return r.status === 0 ? r.stdout : undefined;
  });
  if (text === undefined) return { fail: 'the diff read failed' };
  return { repo, branch, head, diff: parseNumstat(text) };
}

/** The done loop's size step for a done the reviewer would get. 'skip': no review card (the merge path runs as for a
 *  small card); 'review': today's path; 'pending': a git read is in flight. A new done drops the card's older skip
 *  first; a camp-suite evidence re-entry re-checks the skip of its own done and revokes it when it no longer holds. */
export function sizeSkipStep(this: HiveManager, card: HiveTask, msg: HiveMessage, full: string, writtenAtMs: number, evidence: boolean): 'skip' | 'review' | 'pending' {
  const id = card.id;
  const prior = this.skippedDones.get(id);
  const own = !!prior && prior.full === full;
  if (evidence && !own) return 'review';
  if (prior && !own) this.skippedDones.delete(id);
  if (isSmallCard(card as { lane?: unknown }) || !this.reviewerId(card.project)) {
    this.skippedDones.delete(id);
    return 'review';
  }
  let measured: Measured = { fail: 'not measured' };
  if (this.gitPends(writtenAtMs, () => { measured = measure.call(this, card, msg); })) return 'pending';
  this.sizeMeasured.add(id);
  const refuse = (reason: string): 'review' => {
    if (own && evidence) revokeAtReentry.call(this, id, msg, writtenAtMs);
    else if (own) this.revokeSizeSkip(id, reason);
    else this.skippedDones.delete(id);
    return 'review';
  };
  if ('fail' in measured) return refuse((measured as { fail: string }).fail);
  const m = measured as Exclude<Measured, { fail: string }>;
  try { this.sizeSkipDeps.afterMeasure?.(id, m.head); } catch { /* a test seam only */ }
  // Revalidate at apply: the card and the branch head as they are now, not as the reads found them.
  const fresh = (this.readLedger() ?? []).find((c) => (c as HiveTask | null)?.id === id) as HiveTask | undefined;
  if (!fresh) return refuse('the card is gone');
  if (this.resolveBranchHead(m.repo, m.branch) !== m.head) return refuse('the branch moved during the measure');
  const v = sizeSkipVerdict(fresh, m.diff, this.sizeSkipCtx(fresh, msg.from));
  if (!v.skip) return refuse(v.reason);
  this.skippedDones.set(id, { head: m.head, by: msg.from, full });
  if (!(own && prior?.head === m.head)) this.appendLog({ kind: 'review-skipped-small', id, head: m.head, lines: v.lines, files: v.files });
  return 'skip';
}

/** An evidence re-entry revokes its done's skip and stamps the merge review the done skipped, so the merge review
 *  that follows opens the review card instead of merging. */
function revokeAtReentry(this: HiveManager, id: string, msg: HiveMessage, writtenAtMs: number): void {
  if (!this.revokeSizeSkip(id, 'card-changed')) return;
  const now = (this.readLedger() ?? []).find((c) => (c as HiveTask | null)?.id === id) as HiveTask | undefined;
  const reviewer = now ? this.reviewerId(now.project) : undefined;
  const review = now && now.status !== 'done' && reviewer ? mergeReviewStamp(now.review, reviewer, this.storedDone(msg), writtenAtMs, new Date().toISOString()) : null;
  if (review) this.patchTask(id, { review });
}

/** An evidence re-entry whose done no longer routes to the card it skipped (reassigned, closed, moved lanes) revokes. */
export function revokeOrphanSizeSkip(this: HiveManager, full: string, routedId: string | undefined, msg: HiveMessage, writtenAtMs: number): void {
  for (const [id, e] of this.skippedDones) {
    if (e.full !== full || id === routedId) continue;
    revokeAtReentry.call(this, id, msg, writtenAtMs);
    // Nothing routes this done to the card any more, so its merge review would not open the review card: open it here.
    const card = (this.readLedger() ?? []).find((c) => (c as HiveTask | null)?.id === id) as HiveTask | undefined;
    if (card && card.status !== 'done') this.openReviewCard(id, { ...this.withGitReads(writtenAtMs, () => this.reviewMergeInfo(card, msg)), done: this.storedDone(msg) });
  }
}

/** The skip of a card whose merge is at head (or was rebased from workerHead), or undefined. */
export function liveSizeSkip(this: HiveManager, cardId: string | undefined, ...heads: Array<string | undefined>): SkippedDone | undefined {
  if (!cardId) return undefined;
  const e = this.skippedDones.get(cardId);
  return e && heads.some((h) => !!h && h === e.head) ? e : undefined;
}

/** At a non-closing merge: 'close' lets the paperwork close run as today; 'review' opened (or keeps) a review card
 *  instead. A card the size skip judged this session closes without review only from a live skip at the merged head,
 *  sent by its assignee, whose card checks still pass. The entry is dropped on every exit. */
export function sizeSkipCloseGate(this: HiveManager, sender: string, card: HiveTask, result: { repo: string; branch: string; head: string; target: string; worktree?: string }): 'close' | 'review' {
  const id = card.id;
  const entry = this.skippedDones.get(id);
  const measured = this.sizeMeasured.has(id);
  this.skippedDones.delete(id);
  if (card.status === 'done') { this.sizeMeasured.delete(id); return 'close'; }
  if (!entry && !measured) return 'close';
  if (card.reviewPassed || this.reviewerPassedAtTip(id) || isSmallCard(card as { lane?: unknown }) || !this.reviewFlowOn()) return 'close';
  if (entry && entry.head === result.head && entry.by === sender && !sizeSkipCardRefusal(card, this.sizeSkipCtx(card, sender))) {
    this.sizeMeasured.delete(id);
    return 'close';
  }
  if (entry) this.appendLog({ kind: 'review-skip-revoked', id, head: entry.head, reason: entry.head === result.head ? 'card-changed' : 'head-changed' });
  this.openReviewCard(id, { repo: result.repo, branch: result.branch, head: result.head, target: result.target, ...(result.worktree ? { worktree: result.worktree } : {}), note: 'Merged without a code review (its size skip no longer held); review the merged head.' });
  return 'review';
}
