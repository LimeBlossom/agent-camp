// Card 734: an accepted merge that met uncommitted edits in the main tree. The accept and its done stay on the card and
// card.mergeWait names the files; the worker-wake beat replays the done once those files are clean, so no worker is
// started to resend it. The beat clears the wait before it replays, so a retry is an ordinary accepted card.
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';
import type { HarnessFfMergeOutcome } from './harnessFfMerge';
import { type GitAnswer, dirtyOverlap, treeStatus } from './dirtyOverlap';
import { branchTip, defaultGit } from './harnessFfMergeRepo';
import { isBacklogged } from '../shared/backlog';
import { hasOpenAsk } from '../shared/openAsk';

export interface MergeWait {
  cause: 'dirty';
  repo: string;
  target: string;
  branch: string;
  /** The accepted head (reviewPassed.head): an accept of any other head ends the wait. */
  head: string;
  /** The merge's files with uncommitted edits when it was declined; the beat asks git again. */
  files: string[];
  since: string;
}

type Where = Pick<MergeWait, 'repo' | 'target' | 'branch'>;

/** The dirty files that hold the card's merge now, or null when the branch or the repo cannot be read. */
function heldFiles(card: HiveTask, w: Where, git: typeof defaultGit, status: GitAnswer): string[] | null {
  const tip = branchTip(w.repo, w.branch, card.review?.done?.body ?? '', git);
  return tip ? dirtyOverlap(w.repo, w.target, tip, git, status) : null;
}

/** Keeps the accepted done of a merge declined only for dirty files. False, with nothing written, for any other result,
 *  or when the accept does not cover the head the gate judged: the caller's own route runs. A repo the beat could not
 *  read gets no wait either, so a wait the beat cannot see end never starts. A Boss close ends the review before its merge
 *  declines: `ended` is that review, written back only in the write that starts the wait. Written back without a wait,
 *  it would release a card nothing merges. */
export function waitForCleanTree(this: HiveManager, result: HarnessFfMergeOutcome | null | undefined, ended?: HiveTask['review']): boolean {
  if (result?.kind !== 'declined' || result.cause !== 'dirty' || !result.cardId || !result.head) return false;
  const stored = this.reviewLedger().find((t) => t.id === result.cardId);
  const back = ended ? { review: ended } : {};
  const card = stored && { ...stored, ...back };
  const passed = card?.reviewPassed;
  if (!card || !passed || !this.reviewPassedCoversTip(passed, { repo: result.repo, head: result.head, target: result.target })) return false;
  const git = this.ffMergeDeps?.git ?? defaultGit;
  if (!heldFiles(card, result, git, treeStatus(result.repo, git))) return false;
  const wait: MergeWait = { cause: 'dirty', repo: result.repo, target: result.target, branch: result.branch, head: passed.head, files: [...(result.dirtyFiles ?? [])], since: new Date().toISOString() };
  if (!mergeWaitStands({ ...card, mergeWait: wait }) || !this.patchTask(card.id, { ...back, mergeWait: wait })) return false;
  this.appendLog({ kind: 'merge-waits-clean-tree', id: card.id, branch: wait.branch, head: wait.head, files: wait.files });
  return true;
}

/** A wait lasts only as long as the accept it keeps. */
function mergeWaitStands(card: HiveTask): boolean {
  return card.status !== 'done' && !!card.review && !card.bossTriage && card.reviewPassed?.head === card.mergeWait?.head;
}

/** Run on every card a ledger write changes, so a send-back, a card move, a hold or a close ends the wait with the accept. */
export function endStaleMergeWait(card: HiveTask): HiveTask {
  return card.mergeWait && !mergeWaitStands(card) ? { ...card, mergeWait: undefined } : card;
}

/** One beat: replays the accepted done of every waiting card whose files are clean. A parked or backlogged card and one
 *  with an open question to Lime keep their wait. One git status per repo, and none when no card waits. */
export function retryMergeWaits(this: HiveManager): void {
  const git = this.ffMergeDeps?.git ?? defaultGit;
  const statuses = new Map<string, GitAnswer>();
  for (const card of this.reviewLedger()) {
    const wait = card.mergeWait;
    if (!wait || card.workerWait || isBacklogged(card) || hasOpenAsk(card)) continue;
    const status = statuses.get(wait.repo) ?? treeStatus(wait.repo, git);
    statuses.set(wait.repo, status);
    if (heldFiles(card, wait, git, status)?.length) continue;
    if (this.patchTask(card.id, { mergeWait: undefined })) this.replayReviewedDone(card.id);
  }
}
