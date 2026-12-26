/** Which waiting suite job runs next: batch order first, then the starved head, then rank. HiveManager calls the exported ones with itself as `this`. */
import { dependedOnIds, suiteRank } from '../shared/reviewWait';
import { defaultGit } from './harnessFfMerge';
import type { HiveManager } from './hive';
import { type HiveTask, type QueueDecline, queueDeclineLive, SUITE_JOB_PASSED_OVER_MAX } from './hiveTypes';

type SuiteJob = HiveManager['campSuiteJobs'][number];

/** Card 798: a branch the gate declined does not jump the queue again on its card's priority. At the declined tip it
 *  ranks as low (it would only fail again); at a new tip after two or more declines it ranks no higher than medium. */
function declineCapOf(hm: HiveManager, declines: ReadonlyMap<string, QueueDecline>, nowMs: number): { capOf: (job: SuiteJob) => 'same-tip' | 'repeat-declined' | undefined; caps: Map<SuiteJob, 'same-tip' | 'repeat-declined' | undefined> } {
  const caps = new Map<SuiteJob, 'same-tip' | 'repeat-declined' | undefined>();
  const capOf = (job: SuiteJob): 'same-tip' | 'repeat-declined' | undefined => {
    if (caps.has(job)) return caps.get(job);
    const record = job.cardId ? declines.get(job.cardId) : undefined;
    let cap: 'same-tip' | 'repeat-declined' | undefined;
    if (queueDeclineLive(record, job.branch, nowMs, job.agentId)) {
      const tip = (() => { try { return !job.repo ? '' : (hm.ffMergeDeps?.git ?? defaultGit)(job.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.branch}^{commit}`]).stdout.trim(); } catch { return ''; } })();
      cap = tip && tip === record.head ? 'same-tip' : record.count >= 2 ? 'repeat-declined' : undefined;
    }
    caps.set(job, cap);
    return cap;
  };
  return { capOf, caps };
}

/** Card 869: the picker's own ordering inputs, so the Review column shows the position nextCampSuiteJob will really run (read-only). */
export const campKeyOf = (j: { repo?: string; target: string }): string => `${j.repo}\0${j.target}`;
export function suiteOrderInputs(this: HiveManager): { batchOrder: (gtLane: boolean) => readonly string[] | undefined; passedOverMax: number; capOf: (job: SuiteJob) => 'same-tip' | 'repeat-declined' | undefined; skip: (job: SuiteJob) => boolean } {
  const declines = new Map<string, QueueDecline>();
  try { for (const t of (this.readLedger() ?? []) as HiveTask[]) if (t?.id && t.status !== 'done' && t.queueDecline) declines.set(t.id, t.queueDecline); } catch { declines.clear(); }
  const { capOf } = declineCapOf(this, declines, Date.now());
  return { batchOrder: (gt) => this.batchLandingOrder.get(gt), passedOverMax: SUITE_JOB_PASSED_OVER_MAX, capOf: capOf as never, skip: (j) => new Set(this.campRunningKeys.values()).has(campKeyOf(j)) };
}

/** The rank of a waiting job from the ledger as it is now (lower runs first), with or without its decline cap; `caps` holds the caps asked for so far. */
export function suiteRanker(hm: HiveManager): { rankOf: (job: SuiteJob, capped: boolean) => number; caps: ReturnType<typeof declineCapOf>['caps'] } {
  let depended = new Set<string>();
  const priority = new Map<string, unknown>();
  const declines = new Map<string, QueueDecline>();
  try {
    const ledger = (hm.readLedger() ?? []) as HiveTask[];
    depended = dependedOnIds(ledger);
    for (const t of ledger) {
      if (t?.id) priority.set(t.id, t.priority);
      if (t?.id && t.status !== 'done' && t.queueDecline) declines.set(t.id, t.queueDecline);
    }
  } catch { depended = new Set(); priority.clear(); declines.clear(); }
  const { capOf, caps } = declineCapOf(hm, declines, Date.now());
  return { rankOf: (job, capped) => suiteRank(job, { priority, depended }, capped ? capOf(job) : undefined), caps };
}

/** The waiting job to run next: a batch's landing order first, then the head of the lane once SUITE_JOB_PASSED_OVER_MAX later jobs ran ahead of it, then a card other open cards depend on, then by card priority (next, high, medium, low; a job with no card counts as the default), oldest first within each class. */
export function nextCampSuiteJob(this: HiveManager, gtLane: boolean, skip?: (job: HiveManager['campSuiteJobs'][number]) => boolean): HiveManager['campSuiteJobs'][number] | undefined {
  const lane = this.campSuiteJobs.filter((job) => !!job.gtRepo === gtLane && !skip?.(job));
  if (!lane.length) return undefined;
  // A batch's cached verdicts hold only while its passed dones land back to back in batch order: anything merged between them changes their trees and costs each a full suite.
  const order = this.batchLandingOrder.get(gtLane);
  while (order?.length) {
    const job = lane.find((j) => j.branch === order[0]);
    order.shift();
    if (!job) continue;
    this.campSuiteJobs.splice(this.campSuiteJobs.indexOf(job), 1);
    const jumped = lane.indexOf(job);
    passOver(lane, jumped);
    if (jumped > 0) this.appendLog({ kind: 'suite-promoted', branch: job.branch, target: job.target, position: job.position, jumped, reason: 'batch-order', ...(job.agentId ? { agentId: job.agentId } : {}), ...(job.cardId ? { card: job.cardId } : {}) });
    return job;
  }
  const { rankOf, caps } = suiteRanker(this);
  const rank = (job: HiveManager['campSuiteJobs'][number]): number => rankOf(job, true);
  // Every pick passes over all older jobs, so the oldest job always has the most passes: only the head can starve.
  const starved = (lane[0].passedOver ?? 0) >= SUITE_JOB_PASSED_OVER_MAX;
  if (starved) this.appendLog({ kind: 'suite-starved-head', branch: lane[0].branch, target: lane[0].target, position: lane[0].position, passedOver: lane[0].passedOver, ...(lane[0].cardId ? { card: lane[0].cardId } : {}) });
  let best = 0;
  if (!starved) for (let i = 1; i < lane.length; i++) {
    if (rank(lane[i]) < rank(lane[best])) best = i;
  }
  // The cap that changed this pick, if any: the job that would have won on its card's priority alone.
  let uncapped = 0;
  if (!starved && caps.size) for (let i = 1; i < lane.length; i++) {
    if (rankOf(lane[i], false) < rankOf(lane[uncapped], false)) uncapped = i;
  }
  const capped = uncapped !== best ? caps.get(lane[uncapped]) : undefined;
  const picked = lane[best];
  this.campSuiteJobs.splice(this.campSuiteJobs.indexOf(picked), 1);
  passOver(lane, best);
  // Every job before it in the FIFO is still waiting, so `jumped` is how many older jobs it ran ahead of.
  if (best > 0) this.appendLog({ kind: 'suite-promoted', branch: picked.branch, target: picked.target, position: picked.position, jumped: best, ...(capped ? { capped, cappedBranch: lane[uncapped].branch } : {}), ...(picked.agentId ? { agentId: picked.agentId } : {}), ...(picked.cardId ? { card: picked.cardId } : {}) });
  return picked;
}

/** Counts one pass on every older job a pick at `index` ran ahead of. */
function passOver(lane: { passedOver?: number }[], index: number): void {
  for (let i = 0; i < index; i++) lane[i].passedOver = (lane[i].passedOver ?? 0) + 1;
}
