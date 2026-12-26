// The pre-merge review jobs in flight. A job whose card was sent back, reassigned or closed has nothing left to
// decide, so the end of the routing pass that sees it ends the job: its lane moves on and nobody is asked anything.
import { cardAuthor } from '../shared/settleHandoff';
import { heldAfterSendBacks } from './mergeNote';
import { dropSentBackWork, sendBackMark } from './sentBackWork';
import { abortSuiteRun } from './suiteLaneRuns';
import type { HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';

export type ReviewEndReason = 'sent-back' | 'reassigned' | 'closed';

/** Shared by a review run and its job. A run checks `value` after every await and stops when it is set. */
export interface ReviewStop {
  value: boolean;
  /** The run is suspended in reviewWait. Outside it the run itself may be moving the card, which must not end its job. */
  waiting?: boolean;
  /** The commits under review now: they change when the branch moves and is reviewed again. */
  head?: string;
  headFrom?: string;
  /** The suite the run started for a moved target. */
  gate?: { repo: string; candidate: string };
}

export interface ReviewJob {
  /** Resolves when the job was ended early. */
  readonly ended: Promise<void>;
  /** Why it was ended early. */
  reason?: ReviewEndReason;
  /** Why the work no longer needs this job, read from the card now. */
  dead(): ReviewEndReason | undefined;
  end(reason: ReviewEndReason): void;
  /** The run settled: the sweep looks at it no more. */
  finish(): void;
}

interface TrackedJob extends ReviewJob { stop: ReviewStop }

const jobs = new WeakMap<HiveManager, Set<TrackedJob>>();

/** Awaits a step of a review run, marking the run as suspended meanwhile. */
export async function reviewWait<T>(stop: ReviewStop, step: Promise<T>): Promise<T> {
  stop.waiting = true;
  try { return await step; } finally { stop.waiting = false; }
}

/** Ends the suite a stopped review run left going, so it does not compete with the lane's next job. */
export function stopReviewGate(hive: HiveManager, stop: ReviewStop): void {
  if (stop.gate) abortSuiteRun(hive, stop.gate);
}

function cardNow(hive: HiveManager, cardId: string): HiveTask | null | undefined {
  const ledger = typeof hive.readLedger === 'function' ? hive.readLedger() as Array<HiveTask | null> | null : null;
  // null: the ledger does not read, which says nothing about the card.
  return ledger ? ledger.find((t) => t?.id === cardId) : null;
}

/** `closeRequested`: the Boss closed the card and this run lands it, so nothing on the card ends the job. */
export function startReviewJob(hive: HiveManager, work: { sender: string; repo: string; head: string; headFrom?: string; cardId?: string; worktree?: string; stop: ReviewStop; closeRequested?: () => boolean }): ReviewJob {
  const { stop, cardId, sender } = work;
  const first = cardId ? cardNow(hive, cardId) : undefined;
  const mark = first ? sendBackMark(first) : '';
  const firstOwner = first ? cardAuthor(first) : '';
  const firstHeld = !!first && heldAfterSendBacks(first);
  let standing = '';
  let finished = false;
  let settle: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => { settle = resolve; });

  const sentBack = (card: HiveTask): boolean => {
    if (!firstHeld && heldAfterSendBacks(card)) return true;
    const head = stop.head ?? work.head;
    // A send-back judged not to cover this head is not judged again: the check can read git and this runs every pass.
    const judged = `${sendBackMark(card)}\0${head}`;
    if (judged === standing) return false;
    if (dropSentBackWork(hive, 'merge-review', { cardId: card.id, head, headFrom: stop.head ? stop.headFrom : work.headFrom, dir: work.worktree ?? work.repo, mark })) return true;
    standing = judged;
    return false;
  };

  const job: TrackedJob = {
    ended,
    stop,
    dead() {
      if (!first || !cardId || first.status === 'done' || work.closeRequested?.()) return undefined;
      try {
        const card = cardNow(hive, cardId);
        if (card === null) return undefined;
        if (!card || card.status === 'done') return 'closed';
        // Before the owner: a send-back to the pool also changes the owner.
        if (sentBack(card)) return 'sent-back';
        // Not cardOwner: a new assignee of a waiting pool card is released in the same write, so only releasedBy names them.
        const owner = cardAuthor(card);
        // A hand-off can clear the owner of a card under review, so only another worker's name counts.
        return owner && owner !== sender && owner !== firstOwner ? 'reassigned' : undefined;
      } catch (error) {
        console.error('[pre-merge review] card check failed', error);
        return undefined;
      }
    },
    end(reason) {
      if (finished) return;
      job.reason = reason;
      stop.value = true;
      job.finish();
      stopReviewGate(hive, stop);
      settle();
    },
    finish() {
      finished = true;
      jobs.get(hive)?.delete(job);
    },
  };
  const live = jobs.get(hive) ?? new Set<TrackedJob>();
  jobs.set(hive, live.add(job));
  return job;
}

/** End of routeOnce: ends every review job whose card was sent back, reassigned or closed since it started. */
export function sweepReviewJobs(hive: HiveManager): void {
  for (const job of [...(jobs.get(hive) ?? [])]) {
    if (!job.stop.waiting) continue;
    const reason = job.dead();
    if (reason) job.end(reason);
  }
}
