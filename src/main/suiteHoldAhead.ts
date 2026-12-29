// A gate run is not spent on a done the router would hold once the run passes. The queue asks the router's own checks
// before the run, for every done joining a batch, and again after the gate's rebase, then gives a done that would be held
// back to the router, which holds it and tells its worker at once. The router stays the only place that holds a done.
import { basename } from 'node:path';
import { isBossMailTarget } from './bossMail';
import { isReviewReplayFile } from './deadDone';
import { doneTestsReadyRefusal } from './doneTestsReady';
import { tipOf } from './hiveSuiteLanding';
import type { HiveManager } from './hive';
import type { HiveMessage, HiveTask } from './hiveTypes';
import { symptomHoldReason } from './symptomHold';
import { campToolEngine } from '../shared/campToolCall';

type SuiteJob = HiveManager['campSuiteJobs'][number];
export type HoldAheadStage = 'before-run' | 'batch' | 'after-rebase';

/** What the router reads of this job's done: its outbox file, bound to the card and sender the queue recorded. An accepted
 *  done is a replay by its file name alone, as in the router, so a file's own `replay` never counts. */
function queuedDone(hive: HiveManager, full: string, cardId: string, sender: string): HiveMessage {
  const written = JSON.parse(hive.store.readText(full)) as Partial<HiveMessage>;
  return { subject: '', body: '', ...written, act: 'done', from: sender, to: hive.registry().godId ?? 'god', cardId, replay: isReviewReplayFile(basename(full), cardId) } as HiveMessage;
}

/** Why the router would hold this job's done now; undefined lets the gate run. The merge holds come from a dry run of the
 *  router's own evaluation in the merge child, so a hold added there is asked here too.
 *  A done given back once and not held is not asked about again: the router decided, and asking would loop. */
export async function holdAheadReason(hive: HiveManager, job: SuiteJob): Promise<string | undefined> {
  const { full, cardId, agentId } = job;
  if (!full || !cardId || hive.suiteHeldReleases.has(full) || !hive.store.exists(full)) return undefined;
  try {
    const card = hive.cardRecord(cardId) as HiveTask | null;
    if (!card || card.status === 'done') return undefined;
    const { agents, godId: boss } = hive.registry();
    const godId = boss ?? 'god';
    const engine = campToolEngine(agents[agentId ?? card.assignee ?? '']?.provider);
    const ledger = hive.readLedger() ?? [];
    const probe = { act: 'done', to: godId, subject: '', cardId };
    const untested = agentId ? doneTestsReadyRefusal(agentId, probe, ledger, (to) => isBossMailTarget(to, godId), [], engine) : undefined;
    const unread = agentId && card.reworkUnread?.for === agentId ? `card ${cardId}: ${card.reworkUnread.by} sent it back and this session has not read that` : undefined;
    const held = unread ?? untested?.reason ?? symptomHoldReason(hive, card, engine);
    const sender = agentId ?? card.assignee;
    if (held || !job.repo || !sender) return held;
    const merge = await hive.ffMergeOffMain(sender, queuedDone(hive, full, cardId, sender), ledger, false, undefined, true);
    // A refusal rests on the card, the head and projects.json, so the run cannot change it, unless the router says it may clear.
    if (merge?.kind === 'refused') return merge.mayClear ? undefined : merge.reason;
    return merge?.kind === 'skipped' && (merge.reviewGate || merge.awaitsReview) ? merge.reason : undefined;
  } catch (e) {
    // The gate runs as before: the router's own check still stands between the pass and the merge.
    hive.appendLog({ kind: 'suite-hold-check-failed', branch: job.branch, card: cardId, reason: String(e) });
    return undefined;
  }
}

/** Takes the done out of the suite queue, keeping its queue place, and routes it so the router holds it. */
export function releaseHeldAhead(hive: HiveManager, job: SuiteJob, stage: HoldAheadStage, reason: string): void {
  const full = job.full as string;
  hive.appendLog({ kind: 'suite-held-ahead', branch: job.branch, target: job.target, card: job.cardId ?? null, stage, reason });
  hive.suiteHeldReleases.set(full, Date.now());
  // A done replayed from an earlier hold is held for a new reason here, so its worker is mailed again.
  hive.pieceReplayedFiles.delete(full);
  hive.settleSuiteLanding(full, 'gate-held', job.repo ? tipOf(hive, job.repo, job.branch) : undefined);
  hive.campSuiteOutbox.delete(full);
  hive.campSuiteRetries.delete(full);
  hive.clearVerifying(full);
  hive.routeOnce();
}
