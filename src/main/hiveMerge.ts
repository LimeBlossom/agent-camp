// HiveManager: approved merge, rebase timers, ff-merge wiring and gate holds (moved unchanged).
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { agentIdMapper } from './agentRenames';
import { APPROVED_REBASE_TIMEOUT_MS, type ApproveAction, MAX_REBASE_ROUNDS, type MergeAttempt, type MergeLanding, type ReviewLookup, type SettledAttempt, type WritingQuestion, attemptApprovedMerge, bossExceptionNote, classifyAskAnswer, limeApprovalFor, mergedWorkerBody, mergedWorkerMailNeeded, pushedText, rebaseRequestBody, rebaseTimeoutReason, samePatches } from './approvedMerge';
import { cardAuthor, cardOwner } from '../shared/settleHandoff';
import type { CampSuiteEvidence, CampSuitePlan, CampSuiteResult, SuiteRedFile } from './campMergeSuite';
import { DEFAULT_PRIORITY, TASK_PRIORITIES, priorityRank } from '../shared/taskPriority';
import { type EngineLedgerAsk, type EngineLedgerAskInput, LEDGER_WEEK_MS, engineLedgerAsk } from './engineLedger';
import { focusTimeTable, focusTokens } from '../shared/focusedTime';
import type { FfMergeEval, FfMergeInput } from './mergeEvalHost';
import { GATE_HOLD_MAX_ATTEMPTS, type GateHold } from './gateHolds';
import { noteDoneQueued } from './outboxSkip';
import { readStalls, stallShare } from './slicePressure';
import { readMachineLoad } from './unityLoad';
import type { ClearedCampSuite } from './hiveQueueReview';
import { type HarnessFfMergeDeps, type HarnessFfMergeOutcome, type QueuedCampSuite, defaultGit, ffMergeRunsGit, handleHarnessFfMerge, patchKeyOf, prepareQueuedCampSuite, recordedTipLanding, visualApprovalCovers } from './harnessFfMerge';
import { mergeRoster, resolveCommit } from './harnessFfMergeRepo';
import { mergesOf } from './reviewVerdicts';
import { type LandDeps, type LandOutcome, type LandScope, landAndPush } from './mergeLandPush';
import { logRuleSkip } from './ruleHold';
import { logRows } from './jsonlFollow';
import { TARGET_UPSTREAM_KIND, type TargetHeld, type TargetUpstreamRow, type UpstreamGateDeps, gateTargetUpstream, reportTargetHeld } from './targetUpstream';

/** A WWR gate run usually takes 5 to 20 minutes; past this it logs the phase it is in. */
const GT_SUITE_SLOW_MS = 20 * 60_000;

/** One string per repo and target, so a push clears only the Boss-mail dedupe of failures on that pair. */
const landScopeKey = (s: LandScope): string => `${s.repo}\n${s.target}`;
import type { PushOutcome } from './pushTarget';
import { SUITE_LOCK_NOTICE_MS } from './suiteLock';
import { approveAsked, askedApproveAction } from '../shared/approveAsked';
import { bisectGtBatchNarrowed, chainGtCandidate, gtTreeOf } from './gtMergeSuite';
import { gtSuiteGreenRow } from './gtSuiteKey';
import { campKeyOf, suiteRanker } from './hiveSuiteOrder';
// The HiveManager delegates call these through hiveMerge: test/hive-split-surface.test.cjs holds a delegate's text to the merge base.
export { nextCampSuiteJob, suiteOrderInputs } from './hiveSuiteOrder';
import { movedTargetGtGreen } from './gtGreenCarry';
import { type GreenRun, hasSavedGreenHeadRows } from './hiveSuiteLanding';
import { builtFilesFor, needsGateBuild, withBuiltFiles } from './gateBuiltFiles';
import { gateResolutionsOf } from './gateResolution';
import { type HoldAheadStage, holdAheadReason, releaseHeldAhead } from './suiteHoldAhead';
import { hasOpenAsk } from '../shared/openAsk';
import { liveMergeApproval, rebaseOwed } from '../shared/liveApproval';
import { approvedMergeKey, bossHoldsNow, infraCauseOf, leaveBossHeld } from './hiveInfraHold';
import { isBossMailTarget } from './bossMail';
import { approvedHeldLine } from './bossHoldRouting';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { oneLine } from './hiveDocs';
import { mergeProjects, suiteForRepo } from './workspacePaths';
import { ruleSkipsByRepo } from './projects';
import { planTaskMessage } from './taskPatch';
import { gateRunOutsideQueue, laneSuiteRun } from './suiteLaneRuns';
import { SuiteRowNote } from './suiteRowFields';
import { needsNoCommit, reviewCardBrief } from './mergeReview';
import { notePlayerTextFlagged, storedReview, writingReviewInput } from './playerTextGate';
import { tokensError, tokensHasApproval, tokensMovedSinceAsk, tokensNetHigher, tokensReviewText } from '../shared/closeFields';
import { BATCH_DECLINED_TIPS_KEPT, BATCH_RUN_CACHE_MAX, BATCH_RUN_REASON_CHARS, CAMP_BATCH_RUNS_MAX, DECLINE_RESERVE_MS, GATE_DECLINE_BOSS_AT, GATE_CONFLICT_STACKS_MAX, type GateConflictStack, CAMP_BATCH_SIZE_MAX, CAMP_BATCH_SIZE_MIN, SUITE_JOB_PASSED_OVER_MAX, ENGINE_LEDGER_CARD_PREFIX, FF_EVALS_IN_FLIGHT, GT_BATCH_VERDICT_MAX, type QueueDecline, queueDeclineRecord, SAVED_GREEN_SUITES_KEPT, UNRUNNABLE_REVIEW_RETRY_MS, type FfEvalRun, type HiveMessage, type HiveTask } from './hiveTypes';
import { PUSH_ASK_ANSWERS } from './withdrawAsk';
import { dropSentBackWork, sendBackMark } from './sentBackWork';
import type { HiveManager } from './hive';
// The HiveManager delegate calls this through hiveMerge: test/hive-split-surface.test.cjs holds a delegate's text to the merge base.
export { resolveConflictAtGate } from './hiveConflictGate';
import { MERGE_HISTORY_KEPT, MERGE_HISTORY_LOG_ROWS, mergeProgressSnapshot, type MergeLane, type MergeProgressSnapshot, type MergeRunningInput } from '../shared/mergeProgress';



/** True while `agentId`'s start on `card` waits on leftovers the harness could not park. */
export function cloneRefusalHeld(this: HiveManager, agentId: string, card: string | undefined): boolean {
  return !!card && this.cloneHolds.get(agentId) === card;
}



/** A Boss wake request: the next automatic wake retries the start. */
export function releaseCloneHold(this: HiveManager, agentId: string): void { this.cloneHolds.delete(agentId); }



/** Start the pass's ledger batch if none is open. */
export function openLedgerBatch(this: HiveManager): void {
  if (this.ledgerBatch) return;
  const ledger = this.readLedger();
  if (!ledger) return;
  const kept = this.cleanBatchCopy?.of === ledger ? this.cleanBatchCopy.tasks : null;
  this.cleanBatchCopy = null;
  this.ledgerBatch = { tasks: kept ?? structuredClone(ledger), dirty: false, source: ledger };
}



export function savedGreenSuitesFile(this: HiveManager): string | null {
  const root = this.root();
  return root ? join(root, 'suite-green.json') : null;
}



export function savedGreenKey(this: HiveManager, plan: CampSuitePlan): string | undefined {
  const args = ['rev-parse', '--verify', '-q', `${plan.candidate}^{tree}`];
  const r = (this.ffMergeDeps?.git ?? defaultGit)(plan.repo, args);
  const tree = r.status === 0 ? (r.stdout ?? '').trim() : '';
  return tree ? `${plan.repo}\0${plan.base}\0${tree}` : undefined;
}



export function loadSavedGreenSuites(this: HiveManager): Record<string, { line: string; at: string }> {
  if (this.savedGreenSuites) return this.savedGreenSuites;
  const file = this.savedGreenSuitesFile();
  let rows: Record<string, { line: string; at: string }> = {};
  try { if (file && this.store.exists(file)) rows = JSON.parse(this.store.readText(file)) as typeof rows; } catch (e) {
    this.appendLog({ kind: 'suite-green-load-failed', file, reason: String(e) });
  }
  return this.savedGreenSuites = rows && typeof rows === 'object' ? rows : {};
}



export function savedGreenLine(this: HiveManager, plan: CampSuitePlan): string | undefined {
  const key = this.savedGreenKey(plan);
  const line = key ? this.loadSavedGreenSuites()[key]?.line : undefined;
  return typeof line === 'string' && line ? line : undefined;
}



export function saveGreenSuite(this: HiveManager, plan: CampSuitePlan, line: string, head?: { branch: string; cardId?: string; gt?: boolean; ranOn?: GreenRun }): void {
  const key = this.savedGreenKey(plan);
  const file = this.savedGreenSuitesFile();
  if (!key || !file) return;
  // Card 931: a row by base and branch head too, so a replay at the same head on the same target merges on this green.
  const byHead = head ? this.greenHeadRow(plan, head.branch, head.cardId, line) : undefined;
  const rows: Record<string, { line: string; at: string }> = { ...this.loadSavedGreenSuites(), [key]: { line, at: new Date().toISOString() } };
  if (byHead) { delete rows[byHead[0]]; rows[byHead[0]] = head?.ranOn ? { ...byHead[1], ranOn: head.ranOn } : byHead[1]; }
  const byRead = head?.gt ? gtSuiteGreenRow(this, plan, line) : undefined;
  if (byRead) { delete rows[byRead[0]]; rows[byRead[0]] = byRead[1]; }
  // Insertion order is age order: the oldest verdicts fall off first.
  const kept = Object.fromEntries(Object.entries(rows).slice(-SAVED_GREEN_SUITES_KEPT));
  this.savedGreenSuites = kept;
  try { this.atomicWriteJson(file, kept); } catch (e) { this.appendLog({ kind: 'suite-green-save-failed', file, reason: String(e) }); }
}



export function gateHoldsFile(this: HiveManager): string | null {
  const root = this.root();
  return root ? join(root, 'gate-holds.json') : null;
}



export function loadGateHolds(this: HiveManager): void {
  if (this.gateHoldsLoaded) return;
  this.gateHoldsLoaded = true;
  const file = this.gateHoldsFile();
  if (!file || !this.store.exists(file)) return;
  try { this.gateHolds.load(JSON.parse(this.store.readText(file)) as Record<string, GateHold>); } catch (e) {
    this.appendLog({ kind: 'gate-hold-load-failed', file, reason: String(e) });
  }
}



export function saveGateHolds(this: HiveManager): void {
  const file = this.gateHoldsFile();
  if (file) this.atomicWriteJson(file, this.gateHolds.fileSnapshot());
}



/** Card 857: batch verdicts and declined tips outlive a Camp restart in <hive>/batch-verdicts.json. Expectations
 *  (gtBatchExpect) are not saved: a miss after a restart must not blame a batch the old process ran. */
export const BATCH_VERDICTS_FILE = 'batch-verdicts.json';

export function loadBatchVerdicts(this: HiveManager): void {
  if (this.batchVerdictsLoaded) return;
  this.batchVerdictsLoaded = true;
  const root = this.root();
  const file = root ? join(root, BATCH_VERDICTS_FILE) : null;
  if (!file || !this.store.exists(file)) return;
  try {
    const saved = JSON.parse(this.store.readText(file)) as { version?: unknown; verdicts?: unknown; declined?: unknown; runs?: unknown; suspects?: unknown };
    if (saved?.version !== 1 || !Array.isArray(saved.verdicts) || !Array.isArray(saved.declined)) throw new Error(`unsupported batch-verdicts version ${String(saved?.version)}`);
    for (const row of saved.verdicts) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[1] || typeof row[1] !== 'object') continue;
      // A file from before review-first may hold screen verdicts: those greens never stood for a merge.
      if ((row[1] as { screen?: unknown }).screen) continue;
      if (!this.gtBatchVerdicts.has(row[0])) this.gtBatchVerdicts.set(row[0], row[1] as CampSuiteResult);
    }
    // Files from before card 877 hold repo\0tip\0base: the base is dropped so those declines still apply.
    for (const key of saved.declined) if (typeof key === 'string') this.batchDeclinedTips.add(key.split('\0').slice(0, 2).join('\0'));
    for (const row of Array.isArray(saved.runs) ? saved.runs : []) {
      if (Array.isArray(row) && typeof row[0] === 'string' && row[1] && typeof row[1] === 'object') this.batchRunCache.set(row[0], row[1] as CampSuiteResult);
    }
    for (const row of Array.isArray(saved.suspects) ? saved.suspects : []) {
      const value = Array.isArray(row) ? row[1] as { tips?: unknown; files?: unknown } : null;
      if (typeof row[0] === 'string' && Array.isArray(value?.tips) && Array.isArray(value?.files)) this.batchSuspects.set(row[0], { tips: value.tips.filter((t): t is string => typeof t === 'string'), files: value.files.filter((f): f is string => typeof f === 'string') });
    }
  } catch (e) {
    this.appendLog({ kind: 'batch-verdicts-load-failed', file, reason: String(e) });
  }
}

/** A red with no named failing test (a timeout, an infra failure) proves nothing about the done: memory only. */
export function saveBatchVerdicts(this: HiveManager): void {
  if (this.quitting) return;
  const root = this.root();
  if (!root) return;
  const verdicts = [...this.gtBatchVerdicts].filter(([, v]) => v.ok || v.failing.length > 0);
  const runs = [...this.batchRunCache].filter(([, v]) => v.ok || v.failing.length > 0);
  this.atomicWriteJson(join(root, BATCH_VERDICTS_FILE), { version: 1, verdicts, declined: [...this.batchDeclinedTips], runs, suspects: [...this.batchSuspects] });
}

/** Who holds the merge lane for a quit drain: the restart controller, a confirmed close, or tools/camp-restart. */
export type GateDrainOwner = 'restart' | 'close' | 'external' | 'shutdown';

/** Holds both suite lanes for a quit (card 857): the next link waits until every owner has released. */
export function holdGateDrain(this: HiveManager, owner: GateDrainOwner): void {
  if (!this.gateDrainWait) {
    this.gateDrainWait = new Promise<void>((resolve) => { this.gateDrainRelease = resolve; });
    this.gateHeldSince = Date.now();
  }
  this.gateDrainHolds.add(owner);
}

/** Releases one owner's hold; the last release lets the waiting lane links run. */
export function releaseGateDrain(this: HiveManager, owner: GateDrainOwner): void {
  if (!this.gateDrainHolds.delete(owner) || this.gateDrainHolds.size) return;
  const release = this.gateDrainRelease;
  this.gateDrainWait = null;
  this.gateDrainRelease = null;
  this.gateHeldEndedMs = this.gateHeldMs();
  this.gateHeldSince = null;
  release?.();
}



/** The gate judged the done, or its file is gone: the hold row ends. */
export function endGateHold(this: HiveManager, full: string, state: 'released' | 'dropped', why?: string): void {
  this.loadGateHolds();
  const row = this.gateHolds.get(full) ?? this.gateHolds.pendingRelease.get(full);
  if (!this.gateHolds.end(full)) return;
  this.saveGateHolds();
  this.appendLog({ kind: 'gate-hold', state, path: full, ...(row?.cardId ? { id: row.cardId } : {}), branch: row?.branch ?? '', attempts: row?.attempts ?? 0, ...(why ? { reason: why } : {}) });
}



/** The branch ref now, or '' when it cannot be read. */
function liveBranchHead(hive: HiveManager, repo: string, branch: string): string {
  return (hive.ffMergeDeps?.git ?? defaultGit)(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]).stdout.trim();
}

/** More runnable work than cpus: a suite started now would time out on its own load. */
export function gateMachineBusy(this: HiveManager): boolean {
  const { load1, cpus } = readMachineLoad();
  return load1 > cpus;
}

/** True while a held done waits for its retry. Rows whose file is gone end here. */
export function gateHoldWaits(this: HiveManager, full: string): boolean {
  const row = this.gateHolds.get(full);
  if (!row) return false;
  if (!this.store.exists(full)) { this.endGateHold(full, 'dropped', 'done file gone'); return false; }
  const wasHeld = row.state === 'held';
  let moved = false;
  // The branch moved off the head the hold was for: the old retry time says nothing about the new head.
  if (row.headKey && row.headRef && wasHeld) {
    const live = liveBranchHead(this, row.headKey.slice(0, row.headKey.indexOf('|')), row.branch);
    if (live && live !== row.headRef) {
      if (row.parked) { this.endGateHold(full, 'released', 'the branch moved'); return false; }
      row.retryAt = 0;
      moved = true;
    }
  }
  // The done was sent again under the same file name: a new try.
  if (row.parked && row.parkedMtimeMs !== undefined && this.store.stat(full)?.mtimeMs !== row.parkedMtimeMs) { this.endGateHold(full, 'released', 'the done was sent again'); return false; }
  // Card 693: files that timed out under load are run again when the machine has room, up to a bound.
  if (!moved && !row.parked && row.timeouts && wasHeld && Date.now() >= row.retryAt && this.gateMachineBusy() && this.gateHolds.waitBusy(full, Date.now())) {
    this.saveGateHolds();
    this.appendLog({ kind: 'gate-hold', state: 'machine-busy', path: full, ...(row.cardId ? { id: row.cardId } : {}), branch: row.branch, attempts: row.attempts, busyWaits: row.busyWaits });
    return true;
  }
  const waits = this.gateHolds.waits(full, Date.now());
  if (wasHeld && !waits) {
    this.saveGateHolds();
    this.appendLog({ kind: 'gate-hold', state: 'retried', path: full, ...(row.cardId ? { id: row.cardId } : {}), branch: row.branch, attempts: row.attempts });
  }
  return waits;
}



/** The open card whose recorded branch (resolvedBranch, its testsReady branch or branch) is this suite job's branch; none when no card or several cards record it, since a guess could promote the wrong job. */
export function cardForSuiteBranch(this: HiveManager, branch: string): string | undefined {
  try {
    const owners = ((this.readLedger() ?? []) as HiveTask[]).filter((t) => {
      if (!t || t.status === 'done') return false;
      return [(t as { resolvedBranch?: string }).resolvedBranch, t.testsReady?.branch, t.branch].includes(branch);
    });
    return owners.length === 1 ? owners[0].id : undefined;
  } catch { return undefined; /* an unreadable ledger leaves the job without a card, as before */ }
}



/** The landed commit of a queued job's branch tip, when the card's merge record names it. A git failure answers null, so the job runs as queued. */
function landedWhileQueued(hive: HiveManager, plan: QueuedCampSuite, cardId: string | undefined): string | null {
  const card = cardId ? hive.cardRecord(cardId) as Record<string, unknown> | null : null;
  if (!card || !mergesOf(card).some((m) => m.source)) return null;
  const git = hive.ffMergeDeps?.git ?? defaultGit;
  try {
    // Read the branch where the merge step fetches it from: a separate clone's branch can be ahead of the repo's.
    const tip = resolveCommit(resolve(plan.repo, plan.worktree), `refs/heads/${plan.branch}`, git);
    return tip ? recordedTipLanding(card, plan.repo, plan.worktree, plan.target, tip, git) : null;
  } catch {
    return null;
  }
}



/** The card of a done held at the Camp gate is a typed wait until the gate resolves. */
export function markVerifying(this: HiveManager, full: string, cardId: string, branch: string): void {
  this.campSuiteCards.set(full, cardId);
  const card = this.cardRecord(cardId) as HiveTask | null;
  if (card && card.status !== 'done' && card.verifying?.branch !== branch) this.patchTask(cardId, { verifying: { branch, since: new Date().toISOString() } });
}



export function clearVerifying(this: HiveManager, full: string): void {
  const cardId = this.campSuiteCards.get(full);
  if (!cardId) return;
  this.campSuiteCards.delete(full);
  if ((this.cardRecord(cardId) as HiveTask | null)?.verifying) this.patchTask(cardId, { verifying: undefined });
}



/** A held done the gate declined: a pool card goes back to the pool, preferring the worker that did the work, with the
 *  reason on the card, so the worker's current card is not interrupted. False for a card the pool does not own. */
export function returnDeclinedToPool(this: HiveManager, d: { branch: string; reason: string; cardId?: string; head?: string; failing?: readonly string[]; redOnTarget?: readonly string[]; repo?: string; target?: string; cause?: string }, worker: string): boolean {
  const card = d.cardId ? this.cardRecord(d.cardId) as HiveTask | null : null;
  // The fix card is filed whoever owns the declined card (declineToCard does the same for a card outside the pool).
  if (card && card.status !== 'done') this.fileKnownRedFixCard(card.id, d.redOnTarget ?? [], { repo: d.repo, target: d.target });
  // Card 551: a held merge is its worker's to rebase again; the pool would end Lime's approval.
  if (!card || card.assignment !== 'pool' || cardAuthor(card) !== worker || card.status === 'done' || card.approveAction?.pendingRebase) return false;
  const failing = (d.failing ?? []).filter((f) => f.length > 0);
  const note = `Camp gate declined ${d.branch}${d.head ? ` at ${d.head.slice(0, 8)}` : ''}: ${d.reason}`;
  const patch: Partial<HiveTask> = {
    preferredAssignee: worker, preferredUntil: new Date(Date.now() + DECLINE_RESERVE_MS).toISOString(), review: undefined, verifying: undefined,
    // Card 798: every decline counts toward the jump cap, an infra-unknown one with no failing test included.
    queueDecline: queueDeclineRecord(card.queueDecline, d.branch, d.head ?? '', Date.now(), worker),
    ...((failing.length || d.cause === 'diverged') && d.head && d.repo ? { suiteDecline: { repo: d.repo, branch: d.branch, head: d.head, failing, reason: d.reason, at: new Date().toISOString() } } : {})
  };
  const rec = patch.queueDecline as QueueDecline;
  if (rec.count === 1) patch.declineCapBase = undefined;
  const since = rec.count - (rec.count > 1 && typeof card.declineCapBase === 'number' ? card.declineCapBase : 0);
  const held = failing.length > 0 && since >= GATE_DECLINE_BOSS_AT;
  if (held) patch.bossTriage = { at: new Date().toISOString(), reason: `held after ${since} gate declines of ${d.branch}`, waitingOn: 'boss' };
  if (!this.requeuePoolCard(card.id, note, patch)) return false;
  this.appendLog({ kind: held ? 'suite-decline-boss-held' : 'suite-decline-pooled', id: card.id, branch: d.branch, agentId: worker, ...(failing.length ? { failing } : {}), ...(held ? { declines: since } : {}) });
  if (held) {
    this.bossException(card.id, 'gate-decline-cap', `gate-decline-cap:${d.branch}:${rec.count}`, `${card.id}: the Camp gate declined ${d.branch} ${since} times, decide what happens`, [
      `${card.id} (${card.title ?? ''}) was declined by the Camp gate ${since} times with failing tests, so Camp held it instead of returning it to the pool again.`,
      'Work out why the fix keeps going red (a test the worker cannot see failing locally, a conflict with work landed since, too big a card), then decide: rework it yourself with patch_card rework or a todo patch (that allows two more declines), rescope or split it, or close it with merge: false.',
      `Latest decline at ${d.head ? d.head.slice(0, 8) : 'unknown head'}: ${oneLine(d.reason, 300)}`,
      'Failing:', ...failing.slice(0, 10).map((f) => `- ${oneLine(f, 300)}`)
    ].join('\n'));
  }
  return true;
}



/** One WWR gate run under its lane's bound (laneSuiteRun). */
export async function runGtGate(this: HiveManager, plan: CampSuitePlan, target: string, branch = '', note = new SuiteRowNote()): Promise<CampSuiteResult> {
  return laneSuiteRun(this, 'gt', plan, async (abort) => {
    // Card 575: a run far past its usual time says where it is while it is still there.
    const slow = setTimeout(() => this.appendLog({ kind: 'gt-suite-slow', branch, phase: note.openPhases() }), GT_SUITE_SLOW_MS);
    slow.unref?.();
    try {
      return await this.gtSuiteRunner(plan, { signal: abort.signal, onPhase: note.phase, onRedBaseline: (red) => this.redBaselineSeen(red, target), onUnverified: (failed) => this.appendLog({ kind: 'gt-lane-output', target, ...failed }), onLane: (row) => this.appendLog({ kind: 'gt-gate-lane', target, ...row }) });
    } finally {
      clearTimeout(slow);
    }
  });
}



/** The gate verdict for the WWR job at the head of the queue (see batchedGateResult). */
export async function gtQueuedResult(this: HiveManager, plan: QueuedCampSuite, fresh: CampSuitePlan, cardId?: string, headBefore?: string, tested?: SuiteRowNote, gate?: BatchGateRun): Promise<CampSuiteResult> {
  return batchedGateResult.call(this, plan, fresh, { runGate: (candidate) => { tested?.ran(candidate.candidate, false); return this.runGtGate(candidate, plan.target, plan.branch, tested); }, gtLane: true, logKind: 'gt-batch-gate', usedKind: 'gt-batch-verdict-used', cardId, headBefore, gate });
}



let batchSeq = 0;

/** The gate verdict for the job at the head of a lane's queue. With other dones for the same repo and target waiting
 *  behind it in the same lane, one gate runs on all of them combined and only a red one bisects (bisectGtBatchNarrowed); each
 *  covered done then takes its verdict by candidate tree when its own job runs, and runs its own gate if its tree differs. */
export async function batchedGateResult(this: HiveManager, plan: QueuedCampSuite, fresh: CampSuitePlan, lane: { runGate: (candidate: CampSuitePlan, files?: readonly string[]) => Promise<CampSuiteResult>; gtLane: boolean; logKind: string; usedKind: string; cardId?: string; headBefore?: string; gate?: BatchGateRun }): Promise<CampSuiteResult> {
  const git = this.ffMergeDeps?.git ?? defaultGit;
  const verdictKey = (tree: string): string => `${plan.repo}\0${tree}`;
  // A declined tip stays out of later batches whatever the base (card 877): its own job judges it, and rework is a new tip.
  const declinedKey = (tip: string): string => `${plan.repo}\0${tip}`;
  const laneKey = lane.gtLane ? 'gt' : 'camp';
  const runningSuite = [...this.runningSuites].find((r) => r.branch === plan.branch && r.lane === laneKey);
  const runGate = async (candidate: CampSuitePlan, files?: readonly string[]): Promise<CampSuiteResult> => {
    // Card 914: a batch can be up to CAMP_BATCH_RUNS_MAX runs, so a drain waits for the run in flight and this one waits for the drain.
    if (this.gateDrainWait) {
      if (lane.gate) lane.gate.paused = true;
      try { while (this.gateDrainWait) await this.gateDrainWait; } finally { if (lane.gate) lane.gate.paused = false; }
    }
    if (runningSuite) { runningSuite.runs = (runningSuite.runs ?? 0) + 1; runningSuite.runStartedAtMs = Date.now(); }
    return lane.runGate(candidate, files);
  };
  this.loadBatchVerdicts();
  // What the batch that covered this done expected at its turn (card 931): read, not consumed, so a retry says why again.
  const expected = this.gtBatchExpect.get(`${laneKey}\0${plan.repo}\0${plan.branch}`);
  const ownTree = this.gtBatchVerdicts.size || expected ? gtTreeOf(plan.repo, fresh.candidate, git) : null;
  const covered = ownTree ? this.gtBatchVerdicts.get(verdictKey(ownTree)) : undefined;
  if (ownTree && covered) {
    this.gtBatchVerdicts.delete(verdictKey(ownTree));
    this.batchDeclinedTips.delete(declinedKey(plan.candidate));
    this.saveBatchVerdicts();
    this.appendLog({ kind: lane.usedKind, branch: plan.branch, target: plan.target, ok: covered.ok });
    return covered.ok ? { ok: true, line: covered.line } : covered;
  }
  if (expected) this.appendLog({ kind: `${laneKey}-batch-verdict-missed`, branch: plan.branch, target: plan.target, reason: this.batchVerdictMissReason(plan.repo, plan.target, plan.branch, expected, lane.headBefore) });
  // A head a batch already declined is judged alone: batched, it would fail the first group and bisect the whole queue.
  // plan.candidate is the tip as queued: by now the job may have rebased the branch onto the target, giving it a new tip.
  if (this.batchDeclinedTips.delete(declinedKey(plan.candidate))) {
    this.saveBatchVerdicts();
    this.appendLog({ kind: `${lane.logKind}-declined-head-alone`, branch: plan.branch, target: plan.target });
    return runGate(fresh);
  }
  type Item = { branch: string; tip: string };
  const own: Item = { branch: plan.branch, tip: fresh.candidate };
  // A done whose batch verdict missed re-gates only with the dones that batch accepted and that are still queued at the
  // tip it judged: the rest of the queue has no verdict to protect, and batching it again re-bisects the whole queue.
  const sibling = (branch: string, tip: string): boolean => {
    if (!expected) return true;
    const theirs = this.gtBatchExpect.get(`${laneKey}\0${plan.repo}\0${branch}`);
    return !!theirs && theirs.batch === expected.batch && theirs.accepted && theirs.tip === tip;
  };
  // A done the router would hold after the pass joins no batch: held then, it would cost every done behind it its verdict.
  const joining = this.campSuiteJobs.filter((j) => j.repo === plan.repo && !!j.gtRepo === lane.gtLane && j.target === plan.target && j.branch !== plan.branch);
  const holds = await Promise.all(joining.map((job) => holdAheadReason(this, job)));
  for (const [i, job] of joining.entries()) {
    const held = holds[i];
    const at = held ? this.campSuiteJobs.indexOf(job) : -1;
    if (at < 0) continue;
    this.campSuiteJobs.splice(at, 1);
    void job.run({ held }).catch((error) => console.error('[camp auto-merge suite]', error));
  }
  // A job whose done file left the outbox runs only to count itself out: its branch joins no batch.
  const liveJobs = this.campSuiteJobs.filter((j) => !j.full || this.store.exists(j.full));
  const queued = liveJobs.filter((j) => j.repo === plan.repo && !!j.gtRepo === lane.gtLane && j.target === plan.target && j.branch !== plan.branch)
    .map((j) => ({ job: j, branch: j.branch, tip: git(plan.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${j.branch}^{commit}`]).stdout.trim() }))
    .filter((item, i, all) => item.tip && all.findIndex((o) => o.branch === item.branch) === i && sibling(item.branch, item.tip));
  // A tip a batch already declined would only fail again and spend a bisect run; its own job still judges it.
  const knownRed = queued.filter((item) => this.batchDeclinedTips.has(declinedKey(item.tip)));
  if (knownRed.length) {
    this.appendLog({ kind: `${lane.logKind}-skip-declined`, target: plan.target, branches: knownRed.map((item) => item.branch) });
    queued.splice(0, queued.length, ...queued.filter((item) => !knownRed.includes(item)));
  }
  // A tip that conflicts with the base alone fails every group holding it and splits the clean dones around it; its own job resolves or sends it back.
  const conflicting = queued.filter((item) => !chainGtCandidate(plan.repo, fresh.base, [item.tip], git));
  if (conflicting.length) {
    this.appendLog({ kind: `${lane.logKind}-skip-conflict`, target: plan.target, branches: conflicting.map((item) => item.branch) });
    // Card 853: each is judged and sent back now (detached, so this gate is not held up), not at its own turn in the queue.
    for (const item of conflicting) {
      const at = this.campSuiteJobs.findIndex((j) => liveJobs.includes(j) && j.repo === plan.repo && !!j.gtRepo === lane.gtLane && j.target === plan.target && j.branch === item.branch && !j.conflictHandled);
      if (at < 0) continue;
      const [early] = this.campSuiteJobs.splice(at, 1);
      this.appendLog({ kind: `${lane.logKind}-conflict-early`, branch: early.branch, target: plan.target, ...(early.cardId ? { card: early.cardId } : {}) });
      // The files come from a merge of the two tips; the rebase may stop in fewer, which only makes a stack wider than it needs to be.
      const probe = git(plan.repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', fresh.base, item.tip]);
      const stack = this.conflictStackFor(plan.repo, plan.target, probe.status === 1 ? probe.stdout.split('\n').slice(1).filter(Boolean) : []);
      stack.pending++;
      stack.chain = stack.chain.then(() => this.withConflictSlot(() => early.run({ conflictOnly: true, stack }))).catch((error) => console.error('[camp auto-merge suite]', error)).finally(() => { stack.pending--; });
      this.earlyConflictChain = Promise.all([this.earlyConflictChain, stack.chain]).then(() => undefined);
    }
    queued.splice(0, queued.length, ...queued.filter((item) => !conflicting.includes(item)));
  }
  // The gate builds this tip's DLLs in its own job, so what lands is never the tree a batch would test here.
  const build = builtFilesFor(this, plan);
  const unbuilt = build ? queued.filter((item) => needsGateBuild(git, plan.repo, fresh.base, item.tip, build)) : [];
  if (unbuilt.length) {
    this.appendLog({ kind: `${lane.logKind}-skip-unbuilt`, target: plan.target, branches: unbuilt.map((item) => item.branch) });
    queued.splice(0, queued.length, ...queued.filter((item) => !unbuilt.includes(item)));
  }
  const windowKey = `${laneKey}\0${plan.repo}`;
  const window = this.batchWindow.get(windowKey) ?? CAMP_BATCH_SIZE_MAX;
  const firstIn: Item[] = queued.slice(0, window - 1);
  let waiting = firstIn;
  // First-in again after a batch that judged nothing would retry the same front of the queue while the gate keeps failing.
  const voided = this.batchVoided.get(windowKey);
  if (voided !== undefined && queued.length) {
    const { rankOf } = suiteRanker(this);
    waiting = [...queued].sort((a, b) => rankOf(a.job, true) - rankOf(b.job, true)).slice(0, window - 1);
    this.appendLog({ kind: `${lane.logKind}-window`, branch: plan.branch, target: plan.target, window, order: 'rank', reason: 'previous-batch-void', cause: voided, branches: waiting.map((item) => item.branch), pulledIn: waiting.filter((item) => !firstIn.includes(item)).map((item) => item.branch) });
  }
  /** The dones a member's verdict assumes landed before it: the accepted ones ahead of it. */
  const landedBefore = (list: readonly Item[], item: Item): Item[] => list.slice(0, list.indexOf(item));
  if (runningSuite) runningSuite.cards = 1 + waiting.length;
  if (!waiting.length) return runGate(fresh);

  const testedTree = new Map<CampSuiteResult, string>();
  /** The bisect asks again for a group it already gated (the first half alone, then on top of nothing new). */
  const byTree = new Map<string, CampSuiteResult>();
  let green: Extract<CampSuiteResult, { ok: true }> | null = null;
  let runs = 0;
  /** A suite run red with no named failing test (a crash, a kill, a timeout): bisecting it on full suites finds nothing. */
  let unnamedRed: string | null = null;
  const suspectKey = `${laneKey}\0${plan.repo}\0${plan.target}`;
  const suspect = this.batchSuspects.get(suspectKey);
  const suspectItems = suspect ? [own, ...waiting].filter((item) => suspect.tips.includes(item.tip)) : [];
  if (suspect && suspectItems.length) this.appendLog({ kind: `${lane.logKind}-suspects`, target: plan.target, branches: suspectItems.map((item) => item.branch), files: suspect.files.length });
  const outcome = await bisectGtBatchNarrowed<Item>([own, ...waiting], async (group, files) => {
    const combined = chainGtCandidate(plan.repo, fresh.base, group.map((item) => item.tip), git);
    if (!combined) {
      this.appendLog({ kind: `${lane.logKind}-run`, target: plan.target, run: null, size: group.length, last: group[group.length - 1].branch, ok: false, reason: 'does not merge cleanly' });
      return { ok: false, reason: `${group[group.length - 1].branch} does not merge cleanly into the batch candidate`, failing: [] };
    }
    const runKey = `${combined.tree}\0${files?.join('\0') ?? ''}`;
    const known = byTree.get(runKey);
    if (known) return known;
    // A run a restart cut short is replayed from here, so the bisect resumes where it stopped instead of starting over.
    const savedKey = `${laneKey}\0${plan.repo}\0${fresh.base}\0${runKey}`;
    const saved = this.batchRunCache.get(savedKey);
    if (saved) {
      this.appendLog({ kind: `${lane.logKind}-run-reused`, target: plan.target, size: group.length, last: group[group.length - 1].branch, ok: saved.ok, ...(files ? { files: files.length } : {}) });
      byTree.set(runKey, saved);
      testedTree.set(saved, combined.tree);
      if (saved.ok && !files) green = saved;
      return saved;
    }
    runs++;
    const before = readStalls();
    const result = await runGate({ repo: plan.repo, base: fresh.base, candidate: combined.commit }, files ?? undefined).catch((error: unknown) => {
      // A gate past its bound throws out of the whole batch, so the end of this function never sees it.
      if (!this.quitting) this.batchVoided.set(windowKey, (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, BATCH_RUN_REASON_CHARS));
      throw error;
    });
    const stalled = stallShare(before, readStalls());
    this.appendLog({ kind: `${lane.logKind}-run`, target: plan.target, run: runs, size: group.length, last: group[group.length - 1].branch, ok: result.ok, ...(stalled ? { stalled } : {}), ...(files ? { files: files.length } : {}), ...(result.ok ? {} : { reason: result.reason.split('\n')[0].slice(0, BATCH_RUN_REASON_CHARS), failing: result.failing.length, ...(result.files?.length ? { failingFiles: result.files } : {}) }), ...(result.reds?.length ? { reds: result.reds } : {}) });
    if (!result.ok && !result.failing.length && !unnamedRed) unnamedRed = result.reason.split('\n')[0].slice(0, BATCH_RUN_REASON_CHARS);
    byTree.set(runKey, result);
    testedTree.set(result, combined.tree);
    if (!this.quitting && (result.ok || result.failing.length)) {
      this.batchRunCache.delete(savedKey);
      this.batchRunCache.set(savedKey, result);
      while (this.batchRunCache.size > BATCH_RUN_CACHE_MAX) this.batchRunCache.delete(this.batchRunCache.keys().next().value as string);
      this.saveBatchVerdicts();
    }
    // A green on a few files proves nothing about the rest: only a full gate gives the batch its line.
    if (result.ok && !files) green = result;
    return result;
  }, (reserve) => runs + reserve < CAMP_BATCH_RUNS_MAX && !unnamedRed, this.batchLandAt, suspectItems.length ? suspect?.files : null);
  if (!this.quitting) {
    this.batchSuspects.delete(suspectKey);
    if (outcome.unjudged.length && outcome.narrowed?.length) this.batchSuspects.set(suspectKey, { tips: outcome.unjudged.map((item) => item.tip), files: outcome.narrowed });
  }
  // Every verdict this batch records must survive until its done's job runs.
  const keep = Math.max(GT_BATCH_VERDICT_MAX, outcome.accepted.length + outcome.declined.length);
  // A gate the quit killed proves nothing: nothing it returned is remembered or saved (card 857).
  const remember = (tree: string, verdict: CampSuiteResult): void => {
    if (this.quitting) return;
    this.gtBatchVerdicts.delete(verdictKey(tree));
    this.gtBatchVerdicts.set(verdictKey(tree), verdict);
    while (this.gtBatchVerdicts.size > keep) this.gtBatchVerdicts.delete(this.gtBatchVerdicts.keys().next().value as string);
  };
  const markDeclined = (tip: string): void => {
    if (this.quitting) return;
    this.batchDeclinedTips.delete(declinedKey(tip));
    this.batchDeclinedTips.add(declinedKey(tip));
    while (this.batchDeclinedTips.size > BATCH_DECLINED_TIPS_KEPT) this.batchDeclinedTips.delete(this.batchDeclinedTips.values().next().value as string);
  };
  const greenLine = (green as Extract<CampSuiteResult, { ok: true }> | null)?.line ?? '';
  const batchLine = outcome.accepted.length > 1 ? `${greenLine} (one gate on ${outcome.accepted.length} queued dones combined: ${outcome.accepted.map((item) => item.branch).join(', ')})` : greenLine;
  let ownVerdict: CampSuiteResult | undefined;
  outcome.accepted.forEach((item) => {
    if (item === own) { ownVerdict = { ok: true, line: batchLine }; return; }
    // The done lands on top of the accepted ones before it, so that prefix is the tree its own job will see.
    const prefix = chainGtCandidate(plan.repo, fresh.base, [...landedBefore(outcome.accepted, item), item].map((o) => o.tip), git);
    if (prefix) remember(prefix.tree, { ok: true, line: batchLine });
  });
  const ordered = new Set<Item>(outcome.accepted);
  for (const { item, result } of outcome.declined) {
    if (item === own) { ownVerdict = result; continue; }
    const tree = testedTree.get(result);
    if (!tree || result.ok) continue;
    // A red with no named failing test (a timeout) is no verdict for its own job to take, and it is not known red either:
    // only a red that names failing tests keeps its tip out of later batches (card 877).
    if (!result.failing.length) continue;
    markDeclined(item.tip);
    remember(tree, result);
    ordered.add(item);
  }
  // Each covered done's turn, as the verdict assumes it: its tip, and the passed dones before it landed on this base.
  const batch = ++batchSeq;
  for (const item of [own, ...waiting]) {
    if (item === own || !ordered.has(item)) continue;
    const before = landedBefore([own, ...waiting], item).filter((o) => outcome.accepted.includes(o));
    this.gtBatchExpect.set(`${laneKey}\0${plan.repo}\0${item.branch}`, { tip: item.tip, base: fresh.base, priorTips: before.map((o) => o.tip), batch, accepted: outcome.accepted.includes(item) });
  }
  // Batch order, not acceptance order: a declined done's verdict is on the passed dones before it plus itself.
  this.batchLandingOrder.set(lane.gtLane, [own, ...waiting].filter((item) => item !== own && ordered.has(item)).map((item) => item.branch));
  this.saveBatchVerdicts();
  const clean = !outcome.declined.length && !outcome.unjudged.length;
  const judged = outcome.accepted.length > 0 || outcome.declined.some(({ result }) => !result.ok && result.failing.length > 0);
  if (!this.quitting && judged) this.batchVoided.delete(windowKey);
  else if (!this.quitting && unnamedRed) this.batchVoided.set(windowKey, unnamedRed);
  if (!this.quitting) this.batchWindow.set(windowKey, clean ? Math.min(CAMP_BATCH_SIZE_MAX, window + 1) : Math.max(CAMP_BATCH_SIZE_MIN, Math.floor(window / 2)));
  this.appendLog({ kind: lane.logKind, target: plan.target, branches: [own, ...waiting].map((item) => item.branch), runs, window, ...(expected ? { regate: 'batch-siblings' } : {}), accepted: outcome.accepted.map((item) => item.branch), declined: outcome.declined.map(({ item }) => item.branch), ...(outcome.narrowed ? { narrowed: outcome.narrowed } : {}), ...(outcome.unjudged.length ? { unjudged: outcome.unjudged.map((item) => item.branch) } : {}), ...(unnamedRed ? { stopped: unnamedRed } : {}) });
  return ownVerdict ?? runGate(fresh);
}



/** The stack a conflicting done joins: a live one for its repo and target that shares a conflict file with it, else a new one.
 *  A stack is live while it is resolving, or while every branch resolved into it still waits for its turn: once one landed or
 *  was declined, the next done resolves on the target as it then is. */
export function conflictStackFor(this: HiveManager, repo: string, target: string, files: string[]): GateConflictStack {
  const waiting = (s: GateConflictStack, branch: string): boolean => this.campSuiteJobs.some((j) => j.conflictHandled && j.repo === s.repo && j.target === s.target && j.branch === branch);
  this.conflictStacks = this.conflictStacks.filter((s) => s.pending > 0 || (s.members.length > 0 && s.members.every((b) => waiting(s, b))));
  const found = this.conflictStacks.find((s) => s.repo === repo && s.target === target && (files.length ? files.some((f) => s.files.has(f)) : s.files.size === 0));
  if (found) {
    for (const f of files) found.files.add(f);
    return found;
  }
  const made: GateConflictStack = { repo, target, files: new Set(files), chain: Promise.resolve(), pending: 0, members: [], notes: [] };
  this.conflictStacks.push(made);
  return made;
}



/** Runs one early conflict resolve once fewer than GATE_CONFLICT_STACKS_MAX are running. */
export async function withConflictSlot<T>(this: HiveManager, run: () => Promise<T>): Promise<T> {
  if (this.conflictResolvesActive >= GATE_CONFLICT_STACKS_MAX) await new Promise<void>((free) => { this.conflictResolveWaiters.push(free); });
  else this.conflictResolvesActive++;
  try {
    return await run();
  } finally {
    // A waiter takes this slot over; the count drops only when nobody waits.
    const next = this.conflictResolveWaiters.shift();
    if (next) next(); else this.conflictResolvesActive--;
  }
}



/** The merge queue's progress strip: per lane, the suite running now, its expected time from recent real runs, and the jobs waiting in queue order. */
export function mergeProgress(this: HiveManager): MergeProgressSnapshot {
  if (!this.suiteRunHistory) {
    this.suiteRunHistory = (this.logTail(MERGE_HISTORY_LOG_ROWS) as Array<Record<string, unknown>>)
      .filter((r) => r?.kind === 'suite-finished')
      .map((r) => ({ lane: r.lane as string | undefined, durationMs: r.durationMs as number | undefined, outcome: r.outcome as string | undefined, early: r.early, job: r.job, suiteRuns: r.suiteRuns as number | undefined }))
      .slice(-MERGE_HISTORY_KEPT);
  }
  return mergeProgressSnapshot({
    running: [...this.runningSuites],
    queued: this.campSuiteJobs.map((j) => ({ lane: (j.gtRepo ? 'gt' : 'camp') as MergeLane, branch: j.branch, cardId: j.cardId, passedOver: j.passedOver })),
    finished: this.suiteRunHistory,
    nowMs: Date.now(),
    passedOverMax: SUITE_JOB_PASSED_OVER_MAX,
    batchRunsMax: CAMP_BATCH_RUNS_MAX
  });
}

/** A gate job on a suite lane; paused while it waits between suite runs for a drain to end. */
export interface BatchGateRun { since: number; branch: string; paused?: boolean }

/** Marks a lane's gate in flight for the quit drains (card 857); cleared however it ends. */
export async function withBatchGateRun<T>(this: HiveManager, branch: string, run: (gate: BatchGateRun) => Promise<T>): Promise<T> {
  // Two Camp slots can each run a gate (card 3459): one ending must not clear the other's mark.
  const entry: BatchGateRun = { since: Date.now(), branch };
  this.batchGateRuns.add(entry);
  try { return await run(entry); } finally { this.batchGateRuns.delete(entry); }
}



/** Logs a gate suite run that waited on the host suite lock, or ran without it. */
export function logSuiteLock(this: HiveManager, card: string | null, lock: { held: boolean; waitedMs: number }): void {
  if (lock.held && lock.waitedMs < SUITE_LOCK_NOTICE_MS) return;
  this.appendLog({ kind: 'suite-lock', card, held: lock.held, waitedMs: lock.waitedMs });
}



/** onTarget: the target's run failed, so the hold must not spend the branch's attempts. */
export class GateUnverifiedError extends Error {
  /** timeouts: the files that ran past the time limit, when nothing else kept the gate from judging (card 693). */
  constructor(message: string, readonly onTarget: boolean, readonly timeouts?: string[], readonly reds?: SuiteRedFile[], readonly killed?: string[]) { super(message); }
}

/** A verdict of ok:false with no failing test names is runCampMergeSuite saying it could not verify (leak, runner crash): with a hold available that is a gate failure, so it throws into the same path as a timeout. */
export function gateJudgment(this: HiveManager, result: CampSuiteResult, canHold: boolean): CampSuiteResult {
  if (canHold && !result.ok && result.failing.length === 0) {
    const timeouts = result.unverified ? (result.reds ?? []).filter((red) => red.timeout && red.rerun !== 'green' && red.confirm !== 'green').map((red) => red.file) : undefined;
    throw new GateUnverifiedError(result.reason, result.onTarget === true, timeouts, result.reds, result.killed);
  }
  return result;
}



export function queueCampSuite(this: HiveManager, plan: ClearedCampSuite, isCurrent: () => boolean, onResult: (evidence: CampSuiteEvidence) => void | Promise<unknown>, workerIdle?: () => boolean, meta?: { agentId?: string; cardId?: string; full?: string; replay?: boolean; savedChecked?: number }, onGateFailure?: (message: string, head?: { headKey: string; headRef: string; retryAt?: number; cap?: boolean }, onTarget?: boolean, timeouts?: string[]) => void): void {
  // A done's suite job names no card when its routing did not resolve one; the card that recorded this branch is still the card it is for (card 3625).
  const cardId = meta?.cardId ?? this.cardForSuiteBranch(plan.branch);
  const gtLane = plan.kind === 'GT';
  // Card 931: the queue place is kept for the same card at the same head (a re-queue) or a review replay.
  // A done coming back from its saved-green check was noted already: noting it again would release a later review hold.
  const position = meta?.savedChecked ?? this.noteSuiteQueued(plan, cardId, !!meta?.replay);
  if (meta?.full && meta.savedChecked === undefined && cardId) noteDoneQueued(this, cardId, plan.candidate, plan.target, position);
  if (meta?.full && meta.savedChecked === undefined) this.suiteLandingCtx.set(meta.full, { gtLane, repo: plan.repo, target: plan.target, branch: plan.branch, ...(cardId ? { cardId } : {}), head: plan.candidate });
  if (meta?.replay && meta.savedChecked === undefined && hasSavedGreenHeadRows(this, plan, cardId)) {
    // The saved-green check reads git: it runs after the routing pass (card 3045) while the lane waits for its answer,
    // then the done takes the saved-green route or queues again at its kept place with the check done.
    let decided!: () => void;
    this.holdSuiteLaneFor(gtLane, new Promise<void>((r) => { decided = r; }));
    setImmediate(() => {
      try {
        if (isCurrent()) this.queueCampSuite(plan, isCurrent, onResult, workerIdle, { ...meta, savedChecked: position }, onGateFailure);
      } catch (error) {
        console.error('[camp auto-merge suite]', error);
      } finally {
        decided();
      }
    });
    return;
  }
  const savedHead = meta?.replay && meta.savedChecked !== undefined ? this.savedGreenHead(plan, cardId) : undefined;
  if (savedHead && 'row' in savedHead) {
    // An accepted done replayed at the head and target its green suite ran on merges on that green, with no suite job;
    // the lane holds until its merge lands or is declined, as after a suite job.
    let release!: () => void;
    this.holdSuiteLaneFor(gtLane, new Promise<void>((r) => { release = r; }));
    this.appendLog({ kind: 'suite-queued', branch: plan.branch, target: plan.target, position, ...(meta?.agentId ? { agentId: meta.agentId } : {}), ...(cardId ? { card: cardId } : {}) });
    this.appendLog({ kind: 'suite-lane-held', ...(cardId ? { id: cardId } : {}), branch: plan.branch, via: 'saved-green' });
    const { row, base, head } = savedHead;
    const evidence: CampSuiteEvidence = { repo: plan.repo, base, candidate: row.candidate, ...(row.candidate !== head ? { rebasedFrom: head } : {}), result: { ok: true, line: row.line } };
    // Card 826: a suite job under test in this lane read the target already; landing now would move it under that job,
    // so its green would go stale and its batch run again. Wait for that job and its landing first.
    const behind = [...(this.suiteJobInFlight.get(gtLane) ?? [])].filter((j) => j.branch !== plan.branch);
    const waitFor = behind.length ? Promise.all(behind.map((j) => j.done)) : undefined;
    if (waitFor) this.appendLog({ kind: 'suite-lane-held-waited', ...(cardId ? { id: cardId } : {}), branch: plan.branch, behind: behind.map((j) => j.branch).join(', ') });
    void Promise.resolve(waitFor).catch(() => undefined).then(() => (isCurrent() ? onResult(evidence) : undefined)).then(() => release(), (error) => { console.error('[camp auto-merge suite]', error); release(); });
    return;
  }
  // A replay whose target moved under its green may still merge on a green for the moved target.
  const skipSavedGreen = !!savedHead && savedHead.skipped !== 'target-moved';
  ++this.campSuitePending;
  this.appendLog({
    kind: 'suite-queued',
    branch: plan.branch,
    target: plan.target,
    position,
    ...(plan.cleared ? { cleared: plan.cleared } : {}),
    ...(meta?.agentId ? { agentId: meta.agentId } : {}),
    ...(cardId ? { card: cardId } : {})
  });
  // Finish routing (including the merge) before the next job reads the target.
  const job: typeof this.campSuiteJobs[number] = { cardId, ...(meta?.full ? { full: meta.full } : {}), position, branch: plan.branch, target: plan.target, ...(meta?.agentId ? { agentId: meta.agentId } : {}), repo: plan.repo, ...(plan.kind === 'GT' ? { gtRepo: plan.repo } : {}), run: async (opts) => {
    let running: MergeRunningInput | undefined;
    let inFlight: { branch: string; done: Promise<unknown> } | undefined;
    let settleInFlight!: (v: unknown) => void;
    let jobLanding: Promise<unknown> | undefined;
    const settleOwnInFlight = () => { if (inFlight) settleInFlight(Promise.resolve(jobLanding).catch(() => undefined)); };
    try {
      if (!isCurrent()) return;
      // The head landed while this job waited, so there is nothing to test: the merge step reads the same record and skips it. The result is a failure, so it can never merge anything.
      const landed = landedWhileQueued(this, plan, cardId);
      if (landed) {
        this.appendLog({ kind: 'suite-queue-state-dropped', branch: plan.branch, card: cardId, reason: 'merged', landed });
        const landing = onResult({ repo: plan.repo, base: plan.base, candidate: plan.candidate, result: { ok: false, reason: `not run: ${plan.branch} is already on ${plan.target} as ${landed}`, failing: [] } });
        if (landing && typeof (landing as Promise<unknown>).then === 'function') this.holdSuiteLaneFor(gtLane, landing as Promise<unknown>);
        return;
      }
      if (opts?.held) { releaseHeldAhead(this, job, 'batch', opts.held); return; }
      if (opts?.conflictOnly) {
        // Card 853: a batch pass found this tip conflicting with its target. It is judged now, out of turn, and goes back to its worker without waiting for the head of the queue; a conflict the gate resolved queues again with that resolution held.
        const startedAt = Date.now();
        this.appendLog({ kind: 'suite-started', branch: plan.branch, target: plan.target, early: 'conflict', ...(meta?.agentId ? { agentId: meta.agentId } : {}) });
        let early: CampSuiteEvidence | undefined;
        try {
          const prepared = await this.resolveConflictAtGate(plan, await this.prepareSuiteOffMain(plan, workerIdle), cardId, meta?.agentId, opts.stack);
          if ('rebaseFailure' in prepared) early = prepared;
        } catch { /* the job's own turn judges it again */ }
        if (!early) {
          job.conflictHandled = true;
          ++this.campSuitePending;
          const back = this.campSuiteJobs.findIndex((j) => j.position > position);
          if (back < 0) this.campSuiteJobs.push(job); else this.campSuiteJobs.splice(back, 0, job);
          // Its own link may have fired already; chain a fresh one so the re-queued job always runs.
          chain();
          return;
        }
        this.appendLog({ kind: 'suite-finished', branch: plan.branch, target: plan.target, durationMs: Date.now() - startedAt, outcome: 'rebase-failure', early: 'conflict', ...(meta?.agentId ? { agentId: meta.agentId } : {}) });
        const landing = onResult(early);
        if (landing && typeof (landing as Promise<unknown>).then === 'function') this.holdSuiteLaneFor(gtLane, landing as Promise<unknown>);
        return;
      }
      const startedAt = Date.now();
      this.appendLog({ kind: 'suite-started', branch: plan.branch, target: plan.target, ...(meta?.agentId ? { agentId: meta.agentId } : {}) });
      running = { lane: plan.kind === 'GT' ? 'gt' : 'camp', branch: plan.branch, ...(cardId ? { cardId } : {}), startedAtMs: startedAt, cards: 1, runs: 0 };
      this.runningSuites.add(running);
      inFlight = { branch: plan.branch, done: new Promise<unknown>((r) => { settleInFlight = r; }) };
      const lane = this.suiteJobInFlight.get(gtLane) ?? new Set();
      lane.add(inFlight);
      this.suiteJobInFlight.set(gtLane, lane);
      let evidence: CampSuiteEvidence;
      let timedOut = false;
      let headKey: string | undefined;
      let reused = false;
      let snapshotSetupMs: number | undefined;
      const tested = new SuiteRowNote();
      try {
        // The head before the job's rebase moves the ref: the batch expectation recorded it (card 931).
        const headBefore = this.gtBatchExpect.size ? (this.ffMergeDeps?.git ?? defaultGit)(plan.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${plan.branch}^{commit}`]).stdout.trim() : undefined;
        // Asked with the job already in flight: a re-queue of this branch during the read waits behind it.
        const heldAhead = async (stage: HoldAheadStage): Promise<boolean> => {
          const held = await holdAheadReason(this, job);
          if (!held) return false;
          this.appendLog({ kind: 'suite-finished', branch: plan.branch, target: plan.target, durationMs: Date.now() - startedAt, outcome: 'held-ahead', ...(meta?.agentId ? { agentId: meta.agentId } : {}) });
          releaseHeldAhead(this, job, stage, held);
          return true;
        };
        if (await heldAhead('before-run')) return;
        const fresh = await this.resolveConflictAtGate(plan, await this.prepareSuiteOffMain(plan, workerIdle), cardId, meta?.agentId);
        const judged = 'rebaseFailure' in fresh || 'result' in fresh;
        if (!judged && await heldAhead('after-rebase')) return;
        const exactLine = judged || skipSavedGreen ? undefined : this.savedGreenLine(fresh);
        const savedLine = exactLine ?? (judged || skipSavedGreen || !gtLane ? undefined : await movedTargetGtGreen(this, plan, fresh as CampSuitePlan, cardId));
        reused = savedLine !== undefined || ('result' in fresh && !('rebaseFailure' in fresh));
        if (!judged && savedLine === undefined && onGateFailure && plan.kind !== 'GT') {
          headKey = `${plan.repo}|${plan.target}|${fresh.candidate}`;
          this.loadGateHolds();
          this.gateHolds.pruneHeads(headKey, plan.repo, plan.target, plan.branch);
          const spent = this.gateHolds.heads.get(headKey);
          if (spent?.timeouts && spent.runs >= GATE_HOLD_MAX_ATTEMPTS && !this.gateHolds.headInUse(headKey)) this.gateHolds.heads.delete(headKey);
          const cached = this.gateHolds.heads.get(headKey);
          const cap = cached !== undefined && cached.runs >= GATE_HOLD_MAX_ATTEMPTS;
          if (cached && (cap || cached.retryAt > Date.now())) {
            this.appendLog({ kind: 'suite-finished', branch: plan.branch, target: plan.target, durationMs: 0, outcome: 'head-cached', ...(meta?.agentId ? { agentId: meta.agentId } : {}) });
            onGateFailure(cached.reason, { headKey, headRef: liveBranchHead(this, plan.repo, plan.branch), retryAt: cached.retryAt, ...(cap ? { cap: true } : {}) }, cached.onTarget === true, cached.timeouts);
            return;
          }
        }
        const laneKey = plan.kind === 'GT' ? 'gt' : 'camp';
        const expected = savedLine !== undefined ? this.gtBatchExpect.get(`${laneKey}\0${plan.repo}\0${plan.branch}`) : undefined;
        if (expected) this.appendLog({ kind: `${laneKey}-batch-verdict-missed`, branch: plan.branch, target: plan.target, reason: this.batchVerdictMissReason(plan.repo, plan.target, plan.branch, expected, headBefore) });
        evidence = 'rebaseFailure' in fresh || 'result' in fresh
          ? fresh
          : savedLine !== undefined
          ? { ...fresh, result: { ok: true, line: savedLine } }
          : { ...fresh, result: this.gateJudgment(plan.kind === 'GT'
            ? await this.withBatchGateRun(plan.branch, (gate) => this.gtQueuedResult(plan, fresh, cardId, headBefore, tested, gate))
            : await this.withBatchGateRun(plan.branch, (gate) => this.batchedGateResult(plan, fresh, { gate, gtLane: false, logKind: 'camp-batch-gate', usedKind: 'camp-batch-verdict-used', cardId, headBefore, runGate: (candidate, files) => laneSuiteRun(this, 'camp', candidate, (abort, jobDeadlineMs) => {
              tested.ran(candidate.candidate, !!files);
              return this.campSuiteRunner(candidate, { suite: suiteForRepo(this.ffRepoDeps(), candidate.repo), ...(files ? { files } : {}), signal: abort.signal, jobDeadlineMs, onCoreBareRestored: (info) => this.appendLog({ kind: 'camp-suite-core-bare-restored', ...info }), onRun: (run) => tested.timed(run.candidate, run.fileTimes), onSnapshotSetup: ({ setupMs }) => { snapshotSetupMs = Math.max(snapshotSetupMs ?? 0, setupMs); }, onSuiteFlake: (flake) => this.suiteFlakeSeen(meta?.cardId ?? null, flake, plan), onSuiteLock: (lock) => this.logSuiteLock(meta?.cardId ?? null, lock) });
            }) })), Boolean(onGateFailure)) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const unverified = error instanceof GateUnverifiedError ? error : undefined;
        const timeouts = unverified?.timeouts;
        // Timed-out files are held quietly and mailed once at the bound; only a run that never ended is reported at each attempt.
        timedOut = !timeouts && /timed out after/.test(message);
        const onTarget = unverified?.onTarget === true;
        evidence = { ...plan, rebaseFailure: `Camp suite preparation failed: ${message}` };
        if (onGateFailure) {
          // The gate could not judge the branch: the caller holds the done for a retry (or declines once the cap is spent).
          this.appendLog({ kind: 'suite-finished', branch: plan.branch, target: plan.target, durationMs: Date.now() - startedAt, outcome: timedOut ? 'timeout' : 'gate-failure', ...(unverified?.reds?.length ? { reds: unverified.reds } : {}), ...tested.phaseFields(), ...(meta?.agentId ? { agentId: meta.agentId } : {}) });
          if (timedOut) this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: `${plan.branch}: Camp suite timed out`, body: `${message}. The suite for ${plan.branch} onto ${plan.target} was abandoned so the queue can move on; the done is held for a retry.` }, 'harness');
          if (headKey) {
            // The caller saves the table with the file row, so gate-holds.json never lists the head alone.
            const head = this.gateHolds.failHead(headKey, plan.branch, message, Date.now(), onTarget, timeouts, unverified?.killed);
            onGateFailure(message, { headKey, headRef: liveBranchHead(this, plan.repo, plan.branch), retryAt: head.retryAt, ...(unverified?.killed && head.runs >= GATE_HOLD_MAX_ATTEMPTS ? { cap: true } : {}) }, onTarget, timeouts);
          } else onGateFailure(message, undefined, onTarget, timeouts);
          return;
        }
        if (timedOut) this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: `${plan.branch}: Camp suite timed out`, body: `${message}. The suite for ${plan.branch} onto ${plan.target} was abandoned so the queue can move on; the worker was told to resend.` }, 'harness');
      }
      if (headKey) {
        // A verdict ends the head row and stops the done's own hold now; the release is logged once its routing finishes.
        const cleared = this.gateHolds.heads.delete(headKey);
        const released = meta?.full !== undefined && this.gateHolds.release(meta.full);
        if (cleared || released) this.saveGateHolds();
      }
      if (!reused && !('rebaseFailure' in evidence) && evidence.result.ok) this.saveGreenSuite(evidence, evidence.result.line, { branch: plan.branch, cardId, gt: gtLane });
      const finishedOutcome = timedOut ? 'timeout' : 'rebaseFailure' in evidence ? 'rebase-failure' : reused ? 'reused-green-evidence' : 'ran';
      if (this.suiteRunHistory) {
        this.suiteRunHistory.push({ lane: plan.kind === 'GT' ? 'gt' : 'camp', durationMs: Date.now() - startedAt, outcome: finishedOutcome, suiteRuns: running.runs });
        if (this.suiteRunHistory.length > MERGE_HISTORY_KEPT) this.suiteRunHistory.splice(0, this.suiteRunHistory.length - MERGE_HISTORY_KEPT);
      }
      const rowFields = await tested.fields(plan.repo, this.ffMergeDeps?.git);
      this.appendLog({ kind: 'suite-finished', ...rowFields, ...tested.phaseFields(), branch: plan.branch, target: plan.target, lane: plan.kind === 'GT' ? 'gt' : 'camp', durationMs: Date.now() - startedAt, outcome: finishedOutcome, suiteRuns: running.runs, ...(snapshotSetupMs === undefined ? {} : { snapshotSetupMs }), ...(meta?.agentId ? { agentId: meta.agentId } : {}), ...(!('rebaseFailure' in evidence) && !evidence.result.ok && evidence.result.messages?.length ? { red: evidence.result.messages } : {}), ...(!('rebaseFailure' in evidence) && evidence.result.reds?.length ? { reds: evidence.result.reds } : {}) });
      if (cardId && plan.kind !== 'GT' && !reused && !('rebaseFailure' in evidence)) this.suiteRan(cardId, plan.branch, patchKeyOf(plan.repo, evidence.candidate, plan.target));
      // Card 798: any green on the branch (own gate, batch verdict, saved green) ends its decline streak.
      if (cardId && !('rebaseFailure' in evidence) && evidence.result.ok && (this.cardRecord(cardId) as HiveTask | null)?.queueDecline?.branch === plan.branch) this.patchTask(cardId, { queueDecline: undefined });
      const route = async (): Promise<void> => {
        // A landing wait (suiteLandingWait) holds the lane: the next job does not read the target until this merge lands or is declined.
        const landing = onResult(evidence);
        if (landing && typeof (landing as Promise<unknown>).then === 'function') {
          this.holdSuiteLaneFor(gtLane, landing as Promise<unknown>);
          jobLanding = landing as Promise<unknown>;
        }
        // Card 826: a saved-green merge waiting on this job waits for its landing only; the lane chain below holds that
        // merge's own hold too, so settling after it would deadlock.
        settleOwnInFlight();
        await this.suiteLaneLanding.get(gtLane);
      };
      // Two Camp slots judge at once but route and merge one at a time (card 3459).
      if (gtLane) await route(); else await this.campMergeTurn(route);
    } finally {
      if (running) this.runningSuites.delete(running);
      this.campSuitePending = Math.max(0, this.campSuitePending - 1);
      if (inFlight) {
        const mine = inFlight;
        settleOwnInFlight();
        void mine.done.then(() => {
          const lane = this.suiteJobInFlight.get(gtLane);
          lane?.delete(mine);
          if (lane && !lane.size) this.suiteJobInFlight.delete(gtLane);
        });
      }
    }
  } };
  // A kept queue place goes back where it was, not to the back.
  const at = this.campSuiteJobs.findIndex((j) => j.position > position);
  if (at < 0) this.campSuiteJobs.push(job); else this.campSuiteJobs.splice(at, 0, job);
  // Links are chained when jobs queue, so with a deep queue the next link is already waiting: it must look up the landing merges when it fires, not when it was chained,
  // and again after they settle, since a merge that started meanwhile holds the lane too.
  const landed = async (): Promise<void> => {
    for (;;) {
      // A restart or close drain holds the lanes until its quit, or until it is released (card 857).
      if (this.gateDrainWait) { await this.gateDrainWait; continue; }
      const held = this.suiteLaneLanding.get(gtLane);
      await held;
      if (held === this.suiteLaneLanding.get(gtLane) && !this.gateDrainWait) return;
    }
  };
  const campKey = campKeyOf;
  const pick = async (): Promise<void> => {
    if (gtLane) {
      await landed();
      return this.nextCampSuiteJob(true)?.run();
    }
    for (;;) {
      await landed();
      // Card 3459: a job never runs beside one on its own repo and target. That one's batch gate covers the queue behind it,
      // and its merge would move the target under this suite, so the merge gate would run it again.
      const running = new Set(this.campRunningKeys.values());
      const next = this.nextCampSuiteJob(false, (j) => running.has(campKey(j)));
      if (next) {
        this.campRunningKeys.set(next, campKey(next));
        try { await next.run(); } finally { endCampRun(this, next); }
        return;
      }
      // Only jobs on a running target wait: look again once a running job ends, so this link is not lost.
      if (!this.campRunningKeys.size || !this.campSuiteJobs.some((j) => !j.gtRepo)) return;
      await this.campRunEnded;
    }
  };
  const link = (lane: Promise<unknown>) => lane.then(pick).catch((error) => console.error('[camp auto-merge suite]', error));
  const chain = (): void => {
    if (gtLane) { this.gtSuiteLane = link(this.gtSuiteLane); return; }
    // Two Camp slots: the new link joins the one with fewer links waiting on it.
    const slot = this.campSuiteLinks[0] <= this.campSuiteLinks[1] ? 0 : 1;
    this.campSuiteLinks[slot]++;
    const linked = link(slot === 0 ? this.campSuiteLane : this.campSuiteLane2).finally(() => { this.campSuiteLinks[slot]--; });
    if (slot === 0) this.campSuiteLane = linked; else this.campSuiteLane2 = linked;
  };
  chain();
}

function endCampRun(hive: HiveManager, job: object): void {
  hive.campRunningKeys.delete(job);
  const end = hive.campRunEnd;
  hive.campRunEnded = new Promise<void>((resolve) => { hive.campRunEnd = resolve; });
  end?.();
}

/** Runs `turn` alone on the Camp merge chain, so two Camp slots never route or merge at once (card 3459). */
export async function campMergeTurn(this: HiveManager, turn: () => Promise<void>): Promise<void> {
  const run = this.campMergeLane.then(turn);
  this.campMergeLane = run.catch(() => undefined);
  await run;
}


/** Holds the lane's next suite job until `landing` settles, so a merge lands before the next job reads its target. */
export function holdSuiteLaneFor(this: HiveManager, gtLane: boolean, landing: Promise<unknown>): void {
  const held = (this.suiteLaneLanding.get(gtLane) ?? Promise.resolve()).then(() => landing).catch(() => undefined);
  this.suiteLaneLanding.set(gtLane, held);
  if (gtLane) this.gtSuiteLane = this.gtSuiteLane.then(() => held);
  else this.campSuiteLane = this.campSuiteLane.then(() => held);
}


/** `cleanup` turns on the post-merge worktree removal (config harnessMergeCleanup, on by default). */
export function setApprovedMergeDeps(this: HiveManager, deps?: { scratchRoot?: string; cleanup?: () => boolean; rebaseTimeoutMs?: number }): void {
  this.approvedMergeDeps = deps ?? {};
}



export function armRebaseTimeout(this: HiveManager, cardId: string, requestedAt: string, from = Date.parse(requestedAt)): void {
  this.clearRebaseTimeout(cardId);
  const wait = this.approvedMergeDeps.rebaseTimeoutMs ?? APPROVED_REBASE_TIMEOUT_MS;
  const left = Number.isFinite(from) ? Math.max(0, from + wait - Date.now()) : wait;
  const timer = setTimeout(() => {
    this.rebaseTimers.delete(cardId);
    try { this.expireApprovedRebase(cardId, requestedAt, wait); } catch { /* keep the process alive */ }
  }, left);
  timer.unref?.();
  this.rebaseTimers.set(cardId, timer);
}

export function clearRebaseTimeout(this: HiveManager, cardId: string): void {
  const timer = this.rebaseTimers.get(cardId);
  if (timer) clearTimeout(timer);
  this.rebaseTimers.delete(cardId);
}



/** Re-arms the rebase timeouts of held approved merges recorded in the ledger, from
 *  their request time, so an app restart does not leave one waiting forever. */
export function resumeApprovedRebaseTimers(this: HiveManager): void {
  for (const t of this.readLedger() ?? []) {
    const card = t as HiveTask;
    const held = card && typeof card === 'object' && card.status !== 'done' && !card.approveAction?.infraHold ? card.approveAction?.pendingRebase : undefined;
    if (held && rebaseOwed(held)) { if (this.heldOff(card)) this.renewRebaseWait(card.id); else this.armRebaseTimeout(card.id, held.requestedAt ?? held.approvedAt, Date.parse(held.waitFrom ?? held.requestedAt ?? held.approvedAt)); }
  }
}

/** Card 551: the worker's 30 minutes start over. `requestedAt` stays, so a held done that replays still counts as
 *  this request's; `waitFrom` is on the card, so a restart keeps the new wait. */
export function renewRebaseWait(this: HiveManager, cardId: string): void {
  const action = (this.cardRecord(cardId) as HiveTask | null)?.approveAction;
  const held = action?.pendingRebase;
  if (!action || !held || !rebaseOwed(held) || action.infraHold) return;
  const now = new Date();
  this.patchTask(cardId, { approveAction: { ...action, infraHold: undefined, pendingRebase: { ...held, waitFrom: now.toISOString() } } });
  this.armRebaseTimeout(cardId, held.requestedAt ?? held.approvedAt, now.getTime());
}



/** The wait for the worker's rebase done ran out: the Boss takes the merge over. A
 *  request made since (a later round) or a settled card leaves it alone. */
export function expireApprovedRebase(this: HiveManager, cardId: string, requestedAt: string, waitedMs: number): void {
  const card = (this.readLedger() ?? []).find((t) => !!t && typeof t === 'object' && (t as HiveTask).id === cardId) as HiveTask | undefined;
  const action = card?.approveAction;
  const held = action?.pendingRebase;
  if (!card || !action || !held || !rebaseOwed(held) || card.status === 'done' || (held.requestedAt ?? held.approvedAt) !== requestedAt) return;
  // Held off by a project switch: the wait starts over from now, saved on the card, and nothing is mailed.
  if (this.heldOff(card)) { this.renewRebaseWait(cardId); return; }
  // Card 551: a done that waits on its review or the Camp suite is not silence; a done sent back starts a new wait.
  if (this.rebaseDoneWaiting(card, requestedAt)) { this.armRebaseTimeout(cardId, requestedAt, Date.now()); return; }
  // A Boss hold takes no outcome, so the spent wait starts over: a rebase that never comes still reaches the Boss after the lift.
  if (bossHoldsNow(this, cardId)) this.armRebaseTimeout(cardId, requestedAt, Date.now());
  this.settleApprovedMerge(card, action, held.answer, { kind: 'exception', reason: rebaseTimeoutReason(cardOwner(card), waitedMs) });
}



/** Resolves once no approved-merge test run is in flight (tests and the Boss's fixtures wait on it). */
export async function approvedRunsIdle(this: HiveManager): Promise<void> {
  while (this.approvedRuns.size) await Promise.all([...this.approvedRuns.values()].map((r) => r.settled));
}



/** Another card's tests hold the repo. A yes recorded on the card stands and resumeApprovedMerges lands it when that run
 *  settles (releaseRepo), so nobody is mailed. A yes that left no live record would be lost, so the Boss hears that one. */
function waitForBusyRepo(hive: HiveManager, task: HiveTask, action: ApproveAction, answer: string, busyCard: string): { assignee: null; boss: boolean } {
  if (liveMergeApproval(hive.cardRecord(task.id)) === undefined) {
    hive.mailBossAnswer(task, action.q ?? '', answer, `${action.target} is busy: the scoped tests for ${busyCard} are still running after a cherry-pick. ${task.id} stays as it is; approve again once that run settles.`);
    return { assignee: null, boss: true };
  }
  // A second yes during this card's own run keeps the key: that run's outcome is the attempt, not a reason to run it again.
  if (busyCard !== task.id) {
    hive.approvedMergeTries.delete(approvedMergeKey(task.id, action));
    hive.appendLog({ kind: 'approved-merge-waiting', id: task.id, branch: action.branch, behind: busyCard });
  }
  return { assignee: null, boss: false };
}

/** Ends one run's hold on its repo, settles it, and starts the merges that waited. A newer run's hold stays. */
export function releaseRepo(hive: HiveManager, repo: string, own: Promise<void>, settle: () => void): void {
  if (hive.approvedRuns.get(repo)?.settled === own) hive.approvedRuns.delete(repo);
  try {
    settle();
  } catch (e) {
    hive.appendLog({ kind: 'approved-merge-settle-failed', repo, reason: e instanceof Error ? e.message : String(e) });
  } finally {
    if (!hive.quitting) {
      try {
        hive.resumeApprovedMerges();
      } catch (e) {
        hive.appendLog({ kind: 'approved-merge-resume-failed', repo, reason: e instanceof Error ? e.message : String(e) });
      }
    }
  }
}

export function mergeApprovedCard(this: HiveManager, task: HiveTask, action: ApproveAction, answer: string): { assignee: string | null; boss: boolean } {
  task = this.recordLimeApproval(task, answer, action);
  // The code review is its own gate: Lime's yes is recorded, and the accept's replay lands the merge (limeApprovalCovers).
  if (this.reviewFlowOn() && !task.reviewPassed && this.openReviewCardsOf(task.id).length) {
    this.appendLog({ kind: 'approved-merge-awaits-review', id: task.id, branch: action.branch });
    return { assignee: null, boss: false };
  }
  // The Boss may have held the card while this merge waited in memory: nothing lands, reruns or asks the worker.
  if (bossHoldsNow(this, task.id)) return leaveBossHeld(this, task.id, action);
  const busy = this.approvedRuns.get(action.repo);
  // An infra-held retry behind a busy repo is not an attempt and mails nobody: the scan tries it again (card 5370).
  if (busy && action.infraHold) return { assignee: null, boss: false };
  if (busy) return waitForBusyRepo(this, task, action, answer, busy.cardId);
  this.approvedMergeTries.add(approvedMergeKey(task.id, action));
  // Card 734: one merger. This run owns the merge from here, and its own infra hold retries a dirty main tree.
  if (task.mergeWait && this.patchTask(task.id, { mergeWait: undefined })) task = { ...task, mergeWait: undefined };
  const tokensErr = task.project === 'PokeCamp' ? tokensError((task as { tokens?: unknown }).tokens) : undefined;
  const review = task.project === 'PokeCamp' && !tokensErr ? tokensReviewText((task as { tokens?: unknown }).tokens) : undefined;
  const attempt: MergeAttempt = task.project === 'PokeCamp' && !review
    ? { kind: 'exception', reason: `send the typed tokens field (patch_card tokens) before asking Lime for merge approval: ${tokensErr}` }
    : attemptApprovedMerge(action, action.pendingRebase?.patchIds, this.mergeReviewLookup(task, action), gateResolutionsOf(task), () => bossHoldsNow(this, task.id), mergeLandingFor(this, action, task.id, approvalMark(this, task.id)));
  if (attempt.kind === 'review-unrunnable' && action.infraHold) return this.holdInfraMerge(task, action, answer, 'review-service', 'review-wait', `review could not run: ${attempt.reason}`);
  if (attempt.kind === 'review-unrunnable') return this.holdForUnrunnableReview(task, action, answer, attempt.head, attempt.reason);
  if (attempt.kind === 'review-wait') return this.holdForMergeReview(task, action, answer, attempt.head);
  if (attempt.kind === 'review-blocked') return this.sendBackForMergeReview(task, action, answer, attempt.head, attempt.blocking, attempt.noCodeChange);
  if (attempt.kind === 'writing-hold') return holdApprovedForWriting(this, task, action, answer, attempt.head, attempt);
  if (attempt.kind === 'tests-pending') {
    const out = this.holdApprovedRun(task, action, answer, attempt.done, review);
    holdGateLane(this, action.repo);
    return out;
  }
  return this.settleApprovedMerge(task, action, answer, attempt, review);
}



/** The game-writing gate has a question about the approved head: it is asked once, and Lime's approval stays on the card.
 *  The card is handed to resumeApprovedMerges, which lands it once a keep or the Boss's accept clears the hold. */
function holdApprovedForWriting(hive: HiveManager, task: HiveTask, action: ApproveAction, answer: string, head: string, asked: WritingQuestion): { assignee: string | null; boss: boolean } {
  let boss = false;
  // resumeApprovedMerges skips a merge with an infra hold or an owed rebase; it checks the approved patches again itself.
  if (action.infraHold || action.pendingRebase) {
    hive.clearRebaseTimeout(task.id);
    hive.patchTask(task.id, { approveAction: { ...action, infraHold: undefined, pendingRebase: undefined } } as Partial<Omit<HiveTask, 'id'>>);
  }
  hive.holdPlayerText(cardOwner(task), hive.registry().godId ?? 'god', undefined, { branch: action.branch, cardId: task.id }, head, { blocking: [], textAsk: asked.textAsk, unknownLoads: asked.unknownLoads }, head, (why) => {
    boss = true;
    hive.mailBossAnswer(task, action.q ?? '', answer, approvedHeldLine(action.branch, why), false, true);
  });
  hive.approvedMergeTries.delete(approvedMergeKey(task.id, action));
  return { assignee: null, boss };
}



/** The merge review's word on a head of this approved merge. A head with no settled review stands on the reviewer's accept,
 *  as it does on the done path (hiveAutoMerge): only the writing check still runs, and a blocking finding still blocks. */
export function mergeReviewLookup(this: HiveManager, task: HiveTask, action: ApproveAction): ReviewLookup | undefined {
  const reviewer = this.mergeReviewer;
  if (!reviewer) return undefined;
  const { repo, branch, target } = action, read = (head: string) => storedReview(this, task.id, reviewer, repo, head);
  return (head) => {
    const own = read(head);
    if (own.state === 'clean' || own.state === 'unavailable' || own.state === 'blocking') return own;
    const accepted = this.reviewerAcceptStands(task) ? acceptedHeadFor(task, action, head) : undefined;
    if (!accepted) return own;
    const earlier = accepted === head ? own : read(accepted);
    if (earlier.state === 'blocking') return earlier;
    const written = reviewer.writingCheck?.({ repo, branch, head, base: target, card: reviewCardBrief(task, visualApprovalCovers(task as unknown as Record<string, unknown>, repo, target, head)), writing: writingReviewInput(task) });
    if (written?.blocking.length) { notePlayerTextFlagged(this, task.id, written.blocking); return { state: 'blocking', blocking: written.blocking.map((f) => f.text), ...(needsNoCommit(written.blocking) ? { noCodeChange: true as const } : {}) }; }
    if (written?.textAsk?.length || written?.unknownLoads?.length) return { state: 'writing-hold', textAsk: written.textAsk, unknownLoads: written.unknownLoads };
    this.appendLog({ kind: 'auto-merge-review-skipped', repo, branch, head, reason: 'the reviewer accepted this head', id: task.id });
    return { state: 'clean' };
  };
}

/** The head the reviewer accepted when that accept covers `head` of this merge: the same commit, or the same patches rebased. */
function acceptedHeadFor(task: HiveTask, action: ApproveAction, head: string): string | undefined {
  const passed = task.reviewPassed;
  if (!passed || resolve(passed.repo) !== resolve(action.repo) || passed.branch !== action.branch.replace(/^refs\/heads\//, '')) return undefined;
  if (passed.head === head) return passed.head;
  if (task.replayDecline?.head === passed.head) return undefined;
  return samePatches(action.repo, action.target, passed.head, head) ? passed.head : undefined;
}



/** Lime approved a head whose merge review has not landed: nothing merges, the Boss hears once, and the merge
 *  is tried again when the review ends. */
export function holdForMergeReview(this: HiveManager, task: HiveTask, action: ApproveAction, answer: string, head: string): { assignee: string | null; boss: boolean } {
  const reviewer = this.mergeReviewer;
  if (!reviewer || this.reviewWaits.get(task.id) === head) return { assignee: null, boss: false };
  // No review starts while the project is off; retryUnrunnableReviews asks once it is on again.
  if (this.heldOff(task)) {
    this.unrunnableReviews.set(task.id, { head, action, answer, at: 0, running: false });
    return { assignee: null, boss: false };
  }
  // An infra-held retry waiting on its review counts as an attempt and mails nobody; past the cap it is the Boss's (card 5370).
  if (action.infraHold) {
    const held = this.holdInfraMerge(task, action, answer, action.infraHold.cause, 'review-wait', `waiting on merge review of ${head.slice(0, 8)}`);
    if (held.boss) return held;
  }
  this.reviewWaits.set(task.id, head);
  this.appendLog({ kind: 'approved-merge-review-wait', id: task.id, branch: action.branch, head });
  if (!action.infraHold) this.mailBossAnswer(task, action.q ?? '', answer, `waiting on merge review of ${head.slice(0, 8)}: Lime approved ${action.branch}, but the harness lands a head only after its merge review has no unresolved blocking finding. The merge retries when the review lands.`);
  const retry = (): void => {
    if (this.reviewWaits.get(task.id) !== head) return;
    this.reviewWaits.delete(task.id);
    try {
      const card = ((this.readLedger() ?? []) as unknown[]).find((t) => (t as HiveTask | null)?.id === task.id) as HiveTask | undefined;
      const held = card?.approveAction;
      if (!card || card.status === 'done' || !held || held.q !== action.q) return;
      // A review that settled with no stored run and no skip leaves nothing to merge on: re-holding at once would
      // start review after review, so it is held as a review-service failure and the scan retries it (card 5370).
      const state = reviewer.reviewStatus(action.repo, head).state;
      if (state === 'none') {
        this.settleApprovedMerge(card, held, answer, { kind: 'exception', reason: `the merge review of ${head.slice(0, 8)} ended without a recorded result, so the harness did not merge ${action.branch}`, infra: 'review-service' });
        return;
      }
      // Another review of this head is still running: an infra-held merge waits for the scan rather than re-firing.
      if (state === 'pending' && held.infraHold) return;
      this.mergeApprovedCard(card, held, answer);
    } catch (e) {
      this.appendLog({ kind: 'approved-merge-exception', id: task.id, branch: action.branch, target: action.target, reason: `retrying after the merge review threw: ${e instanceof Error ? e.message : String(e)}` });
    }
  };
  void reviewer.reviewBranch({ repo: action.repo, branch: action.branch, head, base: action.target, card: reviewCardBrief(task, visualApprovalCovers(task as unknown as Record<string, unknown> | undefined, action.repo, action.target, head)), ...(task && typeof task.id === 'string' ? { cardId: task.id } : {}) }).then(retry, retry);
  return { assignee: null, boss: true };
}



export function holdForUnrunnableReview(this: HiveManager, task: HiveTask, action: ApproveAction, answer: string, head: string, reason: string): { assignee: string | null; boss: boolean } {
  const held = this.unrunnableReviews.get(task.id);
  this.unrunnableReviews.set(task.id, { head, action, answer, at: Date.now(), running: false });
  if (held?.head === head) return { assignee: null, boss: false };
  this.appendLog({ kind: 'approved-merge-review-unrunnable', id: task.id, branch: action.branch, head, reason });
  this.mailBossAnswer(task, action.q ?? '', answer, `review could not run: ${reason}. Lime approved ${action.branch}, so nothing is wrong with the branch: the merge is held and the review is retried automatically once an engine can run it.`);
  return { assignee: null, boss: true };
}



/** Asks again for every held review that could not run; a settled review lands the merge, or holds it again. */
export function retryUnrunnableReviews(this: HiveManager, now: number = Date.now()): void {
  const reviewer = this.mergeReviewer;
  if (!reviewer) return;
  for (const [id, w] of [...this.unrunnableReviews]) {
    if (w.running || now - w.at < UNRUNNABLE_REVIEW_RETRY_MS || this.heldOffId(id)) continue;
    w.running = true;
    const done = (): void => {
      try {
        const card = ((this.readLedger() ?? []) as unknown[]).find((t) => (t as HiveTask | null)?.id === id) as HiveTask | undefined;
        const held = card?.approveAction;
        if (!card || card.status === 'done' || !held || held.q !== w.action.q) { this.unrunnableReviews.delete(id); return; }
        this.mergeApprovedCard(card, held, w.answer);
        // Still the same entry: the merge went on (or ended) without holding again.
        if (this.unrunnableReviews.get(id) === w) this.unrunnableReviews.delete(id);
      } catch (e) {
        this.unrunnableReviews.delete(id);
        this.appendLog({ kind: 'approved-merge-exception', id, branch: w.action.branch, target: w.action.target, reason: `retrying after the unrunnable merge review threw: ${e instanceof Error ? e.message : String(e)}` });
      }
    };
    const card = ((this.readLedger() ?? []) as unknown[]).find((t) => (t as HiveTask | null)?.id === id) as HiveTask | undefined;
    void reviewer.reviewBranch({ repo: w.action.repo, branch: w.action.branch, head: w.head, base: w.action.target, ...(card ? { card: reviewCardBrief(card, visualApprovalCovers(card as unknown as Record<string, unknown>, w.action.repo, w.action.target, w.head)) } : {}), cardId: id }).then(done, done);
  }
}



/** The approved head has unresolved blocking merge review findings: nothing merges, and the card goes back to its worker. */
export function sendBackForMergeReview(this: HiveManager, task: HiveTask, action: ApproveAction, answer: string, head: string, blocking: string[], noCodeChange?: true): { assignee: string | null; boss: boolean } {
  const worker = cardOwner(task);
  const subject = `Rework ${task.id}: blocking merge review findings`;
  const body = `Lime approved ${action.branch}, but its merge review found blocking issue(s) @ ${head.slice(0, 8)}, so the harness did not merge it:\n${blocking.join('\n')}`;
  const out = this.applyRework('harness', { id: 'merge-review', from: 'harness', to: worker, act: 'request', subject, body, rework: task.id, reworkHead: head, escalate: false, ...(noCodeChange ? { noCodeChange } : {}), timestamp: new Date().toISOString() } as unknown as HiveMessage);
  if (!out.ok) {
    return this.settleApprovedMerge(task, action, answer, { kind: 'exception', reason: `blocking merge review finding(s) on ${head.slice(0, 8)} (${blocking.join('; ')}), but the send-back was refused: ${out.reason}` });
  }
  const requeued = !!out.requeued;
  const approved = ((this.readLedger() ?? []) as unknown[]).find((t) => (t as HiveTask | null)?.id === task.id) as HiveTask | undefined;
  this.patchTask(task.id, { approveAction: undefined, ...(approved?.limeApproval ? { limeApproval: { ...approved.limeApproval, findingFixFrom: head } } : {}) } as Partial<Omit<HiveTask, 'id'>>);
  this.appendLog({ kind: 'approved-merge-review-blocked', id: task.id, branch: action.branch, head, findings: blocking.length, ...(requeued ? { requeued: true } : {}) });
  this.mailBossAnswer(task, action.q ?? '', answer, `The merge review of ${head.slice(0, 8)} has ${blocking.length} blocking finding(s), so the harness did not merge and ${requeued ? 're-queued the card to the pool' : `sent the card back to ${worker || 'its worker'}`}: ${blocking.join('; ')}`);
  return { assignee: requeued ? null : worker, boss: true };
}



/** The cherry-picked commits are on the target and their tests run off the main thread: the repo is held, and
 *  the outcome settles the card when the run ends (a red run has already put the target back). */
export function holdApprovedRun(this: HiveManager, task: HiveTask, action: ApproveAction, answer: string, done: Promise<SettledAttempt>, review?: string): { assignee: string | null; boss: boolean } {
  const repo = action.repo;
  // An infra-held retry into a test run counts as an attempt; the run settles the hold, so the cap waits for its outcome.
  if (action.infraHold) this.holdInfraMerge(task, action, answer, action.infraHold.cause, 'tests-pending', 'the scoped tests are running after a cherry-pick', { cap: false });
  const queuedMark = sendBackMark((this.cardRecord(task.id) as HiveTask | null) ?? task);
  const finish = (attempt: SettledAttempt): void => {
    if (attempt.kind === 'superseded') {
      this.approvedMergeTries.delete(approvedMergeKey(task.id, action));
      this.appendLog({ kind: 'approved-merge-superseded', id: task.id, branch: action.branch, head: action.head });
      return;
    }
    // Settle against the card as it is now: the ledger may have moved while the run was going.
    const now = ((this.readLedger() ?? []) as unknown[]).find((t) => (t as HiveTask | null)?.id === task.id) as HiveTask | undefined ?? task;
    try {
      // Commits that landed are settled whatever was said meanwhile.
      if (attempt.kind !== 'merged' && attempt.kind !== 'already-merged' && dropSentBackWork(this, 'approved-run', { cardId: task.id, head: 'head' in attempt ? String(attempt.head) : action.head, dir: action.worktree, mark: queuedMark })) return;
      this.settleApprovedMerge(now, action, answer, attempt, review);
    } catch (e) {
      this.appendLog({ kind: 'approved-merge-exception', id: task.id, branch: action.branch, target: action.target, reason: `settling the test run threw: ${e instanceof Error ? e.message : String(e)}` });
    }
  };
  const settled: Promise<void> = done
    .catch((e): SettledAttempt => ({ kind: 'exception', reason: `the scoped test run could not finish: ${e instanceof Error ? e.message : String(e)}` }))
    .then((attempt) => releaseRepo(this, repo, settled, () => finish(attempt)));
  this.approvedRuns.set(repo, { cardId: task.id, settled });
  return { assignee: cardOwner(task) || null, boss: true };
}



/** Writes Lime's approve of an ask onto the card: the top-level limeApproval of the asked merge action and the tokens one. */
export function recordApprovalFromAnswer(this: HiveManager, task: HiveTask, a: string, askedAction?: ApproveAction): void {
  if (askedAction) {
    const answeredAt = new Date().toISOString();
    // A hold that predates approvalHeldAt is dated by the answer it is answered with, so approval lifts it; a later Boss re-hold stamps later and beats it.
    const net = (task as { tokens?: { net?: unknown } }).tokens?.net;
    const approval = limeApprovalFor(askedAction, answeredAt, typeof net === 'string' ? net : undefined);
    this.patchTask(task.id, { limeApproval: approval, ...(task.approvalRequired === true && !task.approvalHeldAt ? { approvalHeldAt: answeredAt } : {}) } as Partial<Omit<HiveTask, 'id'>>);
    this.appendLog({ kind: 'lime-approval-recorded', id: task.id, head: approval.head, branch: askedAction.branch, target: askedAction.target, ...(approval.net ? { net: approval.net } : {}) });
  }
  this.recordLimeApproval(task, a, askedAction);
}



/** Re-records Lime's good on every open net higher PokeCamp card that has it in humanQA but no tokens.limeApproval
 *  (his answer was dropped before the snapshot rule: cards 2409, 2961, 2067). Writes only; no worker is mailed. */
export function replayRecordedApprovals(this: HiveManager): string[] {
  const replayed: string[] = [];
  for (const t of (this.readLedger() ?? []) as HiveTask[]) {
    if (!t || typeof t !== 'object' || t.project !== 'PokeCamp' || t.status === 'done') continue;
    const tokens = (t as { tokens?: unknown }).tokens;
    if (!tokensNetHigher(tokens) || tokensHasApproval(tokens)) continue;
    const qa = Array.isArray(t.humanQA) ? t.humanQA : [];
    for (let i = qa.length - 1; i >= 0; i--) {
      const e = qa[i] as { q?: unknown; a?: unknown };
      if (typeof e?.q !== 'string' || typeof e.a !== 'string' ) continue;
      // A change request spends the ask (approveAction moves to spentApproveAction): a good answered but unrecorded before a restart still records against it.
      const spent = (t as { spentApproveAction?: { q?: unknown } }).spentApproveAction;
      const asked = askedApproveAction(t, e.q) ?? (spent && typeof spent === 'object' && spent.q === e.q ? spent as ApproveAction : undefined);
      if (!asked && !approveAsked(t, e.q)) continue;
      // Same rule as the live answer route: a good on an ask whose tokens moved since it was posted is not recorded.
      if (asked && tokensMovedSinceAsk(asked.tokensAtAsk, tokens)) break;
      if (classifyAskAnswer(e as { approves?: unknown }, e.a) === 'approve') {
        this.recordApprovalFromAnswer(t, e.a, asked);
        replayed.push(t.id);
      }
      break;
    }
  }
  if (replayed.length) this.appendLog({ kind: 'approval-replayed', ids: replayed });
  return replayed;
}



/** Lime approved this merge ask: the one place tokens.limeApproval is written, and only for a net higher card whose
 *  tokens still match the ones the approve action's ask showed him (its tokensAtAsk).
 *  The same write ends the net-higher hold (card 2181), so the close goes through on this answer. */
export function recordLimeApproval(this: HiveManager, task: HiveTask, answer: string, action?: ApproveAction): HiveTask {
  const tokens = (task as { tokens?: unknown }).tokens;
  if (task.project !== 'PokeCamp' || tokensError(tokens) || !tokensNetHigher(tokens) || tokensHasApproval(tokens)) return task;
  if (action && tokensMovedSinceAsk(action.tokensAtAsk, tokens)) return task;
  const next = { ...(tokens as Record<string, unknown>), limeApproval: `Lime approved the merge ask on ${new Date().toISOString().slice(0, 10)}: ${answer.trim().slice(0, 80)}` };
  const patch = { tokens: next, ...(task.netHigherHeld === true && task.approvalRequired === true ? { approvalRequired: false } : {}) } as Partial<Omit<HiveTask, 'id'>>;
  return this.patchTask(task.id, patch) ? { ...task, ...patch } as HiveTask : task;
}



/** What the approval of a run is: the ask, the branch and heads it names, and the send-back mark. Empty on a closed card. */
const approvalMark = (hive: HiveManager, cardId: string): string => {
  const c = hive.cardRecord(cardId) as HiveTask | null;
  const a = c?.approveAction;
  const rp = c?.reviewPassed;
  return !c || c.status === 'done' ? '' : JSON.stringify([a?.q, a?.askedAt, a?.branch, a?.head, rp?.head, sendBackMark(c)]);
};
/** The gate and the approval check a branch with merge commits needs. Take it when the run starts: `mark` is that moment's approval. */
export function mergeLandingFor(hive: HiveManager, action: { repo: string; branch: string; target: string; worktree: string }, cardId: string, mark = approvalMark(hive, cardId)): MergeLanding {
  return {
    stands: () => !!mark && approvalMark(hive, cardId) === mark,
    gateFor: (repo) => {
      const deps = hive.ffRepoDeps();
      const suite = suiteForRepo(deps, repo);
      if (repo === deps.repos?.Camp || (suite && repo !== deps.repos?.GT)) return { builtFiles: [], run: async ({ base, candidate }) => {
        const plan = { repo, base, candidate };
        const res = await gateRunOutsideQueue(hive, action.branch, () => laneSuiteRun(hive, 'camp', plan, (abort, jobDeadlineMs) => hive.campSuiteRunner(plan, { suite, signal: abort.signal, jobDeadlineMs })));
        if (res.ok) return { ok: true, head: candidate };
        return { ok: false, reason: res.reason, ...(res.failing.length ? {} : { infra: 'test-run' as const }) };
      } };
      if (repo !== deps.repos?.GT) return null;
      const build = builtFilesFor(hive, { kind: 'GT' });
      return { builtFiles: build?.files ?? [], run: async ({ base, candidate }) => {
        const plan = { repo, kind: 'GT', target: action.target, branch: action.branch, worktree: action.worktree, candidate, base } as QueuedCampSuite;
        const fresh = build ? await withBuiltFiles(hive, plan, { repo, candidate, base }, build, { cardId }) : { repo, candidate, base };
        if ('rebaseFailure' in fresh) return { ok: false, reason: String(fresh.rebaseFailure) };
        const res = await gateRunOutsideQueue(hive, action.branch, () => hive.runGtGate(fresh as CampSuitePlan, action.target, action.branch));
        if (res.ok) return { ok: true, head: fresh.candidate };
        return { ok: false, reason: res.reason, ...(res.failing.length ? {} : { infra: 'test-run' as const }) };
      } };
    }
  };
}
/** A gated run keeps its suite lane until it lands or stops, so only a job already in flight can move the target. */
export function holdGateLane(hive: HiveManager, repo: string): void {
  const run = hive.approvedRuns.get(repo);
  const deps = hive.ffRepoDeps();
  const gt = repo === deps.repos?.GT;
  if (run && (gt || repo === deps.repos?.Camp || suiteForRepo(deps, repo))) hive.holdSuiteLaneFor(gt, run.settled);
}

/** Writes the outcome of one approved-merge attempt to the card and mails whoever it
 *  concerns: the worker on a merge or a rebase request, the Boss on anything else. */
export function settleApprovedMerge(this: HiveManager, task: HiveTask, action: ApproveAction, answer: string, attempt: SettledAttempt, review?: string): { assignee: string | null; boss: boolean } {
  // Every outcome passes here, so a card the Boss holds by now takes none of them. Commits that already landed are settled as merged.
  const landed = attempt.kind === 'merged' || attempt.kind === 'already-merged';
  if (attempt.kind === 'boss-held' || (!landed && bossHoldsNow(this, task.id))) return leaveBossHeld(this, task.id, action);
  const assignee = cardOwner(task);
  const q = action.q ?? '';
  const now = new Date().toISOString();
  const ledger = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
  const plan = (body: Record<string, unknown>): Partial<Omit<HiveTask, 'id'>> | null => {
    const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now, body: { id: task.id, ...body } });
    return p.ok && p.kind === 'patch' ? (p.patch as Partial<Omit<HiveTask, 'id'>>) : null;
  };
  this.clearRebaseTimeout(task.id);
  const exception = (reason: string): { assignee: string | null; boss: boolean } => {
    this.appendLog({ kind: 'approved-merge-exception', id: task.id, branch: action.branch, target: action.target, reason });
    const p = plan({ notesAppend: `Lime approved; harness did not merge: ${reason}` });
    if (p) this.patchTask(task.id, { ...p, approveAction: undefined });
    // Card 858: the approved merge that did not land is Lime's call again, with the reason.
    this.routeReviewWait(task.id, { cause: 'approved-merge-failed', reason: `Lime approved, but the harness did not merge: ${reason}`, source: action as unknown as Record<string, unknown>, told: true });
    this.mailBossAnswer(task, q, answer, bossExceptionNote(action, reason), false, true);
    return { assignee: null, boss: true };
  };

  if (attempt.kind === 'exception') {
    // Card 5370: an infrastructure failure keeps Lime's approval; the scan retries it until the cap.
    const cause = infraCauseOf(attempt);
    if (cause) return this.holdInfraMerge(task, action, answer, cause, 'exception', attempt.reason);
    return exception(attempt.reason);
  }
  if (attempt.kind === 'superseded') return { assignee: null, boss: false };
  if (attempt.kind === 'needs-rebase') {
    // Card 491: a diverged or held target is the target's exception: the approval is held (the scan retries it), not sent back as a rebase.
    const upstream = gateTargetUpstream(action.repo, action.target, targetUpstreamDeps.call(this, action.repo, action.target), { fetch: false });
    if (!upstream.proceed && upstream.held) {
      reportHeldTarget.call(this, upstream.held);
      return this.holdInfraMerge(task, action, answer, 'target-repo', 'exception', upstream.reason ?? `${action.target} is held`);
    }
    const attempts = (action.pendingRebase?.attempts ?? 0) + 1;
    if (attempts > MAX_REBASE_ROUNDS) return exception(`${action.branch} still does not fast-forward onto ${action.target} after ${MAX_REBASE_ROUNDS} rebase request(s)`);
    const pendingRebase = { approvedAt: action.pendingRebase?.approvedAt ?? now, requestedAt: now, answer, approvedHead: action.pendingRebase?.approvedHead ?? attempt.approvedHead, patchIds: attempt.patchIds, attempts };
    const why = attempt.why;
    // Card 2478: the rebase is a card move. The held approval stays on the card and no review is set (a card awaiting
    // review is derived-blocked and would not seed the fresh session); the done retries the merge.
    // An archived, held or switched-off worker cannot rebase: the card moves to a free worker (a held approval keeps the card out of the pool).
    // Card 2178: a worker busy on another card is not waited on either; the rebase stays with it only when nobody is free.
    const unavailable = this.isAgentUnavailableOrOff(assignee);
    const busyOn = unavailable ? null : this.busyCardOf(assignee, task.id, ledger as HiveTask[]);
    const free = unavailable || busyOn ? this.freeWorkerFor(ledger as HiveTask[], task) : undefined;
    const owner = unavailable ? free?.id : busyOn ? free?.id ?? assignee : assignee;
    const notLive = free !== undefined && owner === free.id && !free.live;
    // A card with a held approval cannot go to the pool (poolWorkError: an approve action needs manual assignment), so with no fitting free worker the Boss hears it.
    if (!owner) return exception(`${assignee} is unavailable and no free worker fitting ${task.id} (project, kinds, needs) could take the rebase of ${action.branch} onto ${action.target}`);
    const lead = `Lime approved; the harness could not land ${action.branch} (${why}), so ${owner} rebases${owner !== assignee ? ` (moved from ${assignee}, who is ${busyOn ? `busy on ${busyOn}` : 'unavailable'})` : ''} and the harness retries the merge on the done`;
    if (!this.cardMove(task.id, `${lead}. Rebase ${action.branch} onto ${action.target} for ${task.id}: ${rebaseRequestBody(task, action, why)}`, { approveAction: { ...action, pendingRebase, infraHold: undefined }, ...(owner !== assignee ? { assignee: owner, assignment: 'manual' } : {}) })) return exception('the ledger refused the rebase bookkeeping');
    this.armRebaseTimeout(task.id, now);
    this.appendLog({ kind: 'approved-merge-rebase', id: task.id, branch: action.branch, target: action.target, attempts, why });
    this.mailBossAnswer(task, q, answer, `The harness could not land ${action.branch} on ${action.target}: ${why}. ${owner || 'The worker'} was asked to rebase${notLive ? ' but is not live, so it starts only when it next wakes' : ''}; the held merge retries on its done.`);
    return { assignee: owner, boss: true };
  }

  this.notifyMerged({ repo: action.repo, branch: action.branch, target: action.target, head: attempt.head, before: attempt.kind === 'merged' ? attempt.before : undefined });
  const sha = attempt.head.slice(0, 8);
  const picked = attempt.kind === 'merged' && attempt.mode === 'cherry-pick';
  const byMerge = attempt.kind === 'merged' && attempt.mode === 'merge';
  const verb = byMerge ? `merged ${action.branch} into ${action.target} (now ${sha}), checks green` : picked ? `cherry-picked ${action.branch} onto ${action.target} (now ${sha}), scoped tests green`
    : attempt.kind === 'merged' ? `fast-forwarded ${action.target} to ${sha}` : `found ${action.branch} already in ${action.target} (${sha})`;
  const broken = attempt.worktreeProblem?.broken ? ` Worker worktree broken: ${attempt.worktreeProblem.detail}` : '';
  // The landed target goes to its upstream, never forced; a failure or a missing upstream is reported, not retried.
  const upstream = attempt.kind === 'already-merged' ? this.gitRead(action.repo, ['rev-parse', '--verify', `${action.target}@{upstream}`]) : undefined;
  const pushed = upstream?.status === 0 && upstream.stdout.trim() === attempt.head
    ? { push: 'up-to-date' as const } : this.pushApprovedTarget(task.id, action, attempt.head);
  const pushNote = ` ${pushedText(pushed, action.target).replace(/^./, (c) => c.toUpperCase())}.`;
  const result = `Lime approved ("${answer}"); harness ${verb} from ${action.branch}.${pushNote}${broken}`;
  const p = plan({ status: 'done', result: review ? `${result}\n${review}` : result, notesAppend: result });
  const outcome = p ? this.closeTask(task.id, { ...p, approveAction: undefined }) : 'refused';
  this.flushDeferredAsks();
  const landedSha = attempt.kind === 'merged' ? attempt.head : attempt.tip;
  // A cherry-pick copies the branch head of the attempt, which a rebase moves past the head Lime was asked about.
  const source = (attempt.kind === 'merged' && attempt.tip) || action.head;
  if (outcome === 'refused') {
    this.recordCardMerge(task.id, { sha: landedSha, repo: action.repo, target: action.target, source });
    this.appendLog({ kind: 'approved-merge-exception', id: task.id, branch: action.branch, target: action.target, reason: 'merged, but the ledger refused to close the card' });
    this.mailBossAnswer(task, q, answer, `The harness ${verb} on Lime's approve, but the ledger refused to close the card; close it yourself.`, false, true);
    return { assignee: null, boss: true };
  }
  this.appendLog({ kind: outcome === 'held' ? 'approved-merge-held' : 'approved-merge', id: task.id, branch: action.branch, target: action.target, head: attempt.head, mode: attempt.kind === 'merged' && picked ? 'cherry-pick' : byMerge ? 'merge' : attempt.kind });
  const cleanup = this.closeoutNow({
    repo: action.repo, worktree: action.worktree, branch: action.branch, target: action.target,
    head: landedSha, source,
    ...(attempt.kind === 'merged' ? { before: attempt.before } : {}), workerId: assignee, picked
  }, 'approved-merge-cleanup', task.id);
  // A restart cut the landing's own mail: the target already holds the merge the harness made of this tip.
  const cutLanding = attempt.kind === 'already-merged' && this.gitRead(action.repo, ['log', '-1', '--merges', '--format=%P', action.target]).stdout.trim().split(' ')[1] === attempt.tip;
  if (mergedWorkerMailNeeded(cleanup, attempt.worktreeProblem)) this.send({ to: assignee, act: 'inform', subject: `MERGED ${task.id}: ${action.branch} into ${action.target} (${sha})`, body: mergedWorkerBody(task, action, answer, attempt.head, cleanup, attempt.worktreeProblem, picked ? 'cherry-pick' : byMerge || cutLanding ? 'merge' : 'fast-forward', pushed) }, 'harness');
  if (picked || byMerge || cutLanding) {
    // The harness landed commits the worker did not rebase: the Boss hears it; the worker only learns it merged.
    this.mailBossAnswer(task, q, answer, `The harness ${verb} from ${action.branch}.${pushNote}`);
    return { assignee, boss: true };
  }
  return { assignee, boss: false };
}



/** Pushes the approved target (never forced) through the shared land helper; a failure files the ASK ME. */
export function pushApprovedTarget(this: HiveManager, id: string, action: ApproveAction, head: string): PushOutcome {
  const out = this.landPush('approved-merge', action.repo, action.target, head, id, true);
  return { push: out.state === 'push-failed' ? 'failed' : out.state, ...(out.pushError ? { pushError: out.pushError } : {}) };
}



/** The land deps of the done and close merge routes: the ASK ME waits for the caller's own card patch (flushDeferredAsks), so a stale-ledger patch cannot overwrite it. */
export function ffLandDeps(this: HiveManager): LandDeps {
  return { ...this.landDeps(), ask: (q, c, l) => { this.deferredAsks.push(q, c, l); } };
}



/** The merge deps with the repo map and bases read live from projects.json (every project with a repo, card 1240) when
 *  setFfMergeDeps pinned none (card 2427). A pinned map keeps its legacy bases unless bases are pinned too. */
export function ffRepoDeps(this: HiveManager): HarnessFfMergeDeps {
  const ruleSkips = ruleSkipsByRepo(this.root());
  if (this.ffMergeDeps?.repos) return { ruleSkips, ...this.ffMergeDeps };
  const live = mergeProjects(this.root());
  return { ruleSkips, ...this.ffMergeDeps, repos: live.repos, bases: { ...live.bases, ...this.ffMergeDeps?.bases }, suites: live.suites };
}



/** The deps every handleHarnessFfMerge call takes: always carries land deps, even when setFfMergeDeps was never called. */
export function ffDeps(this: HiveManager): HarnessFfMergeDeps {
  return { ...this.ffRepoDeps(), land: this.ffMergeDeps?.land ?? this.ffLandDeps() } as HarnessFfMergeDeps;
}



/** In place only with a fake git (tests) or no child entry; a real git runs in the child. */
export function ffEvalInPlace(this: HiveManager): boolean {
  return !!this.ffMergeDeps?.git || !this.mergeEval.available();
}



export function ffMergeInput(this: HiveManager, sender: string, msg: HiveMessage, tasks: readonly unknown[], closing: boolean, evidence: CampSuiteEvidence | undefined, dryRun: boolean, expectedHead?: string): FfMergeInput {
  const deps = this.ffRepoDeps();
  const local = deps.localOnlyAgents;
  return {
    sender, msg, tasks, repos: deps.repos ?? {}, ...(deps.bases ? { bases: deps.bases } : {}), ruleSkips: deps.ruleSkips,
    ...(deps.suites ? { suites: deps.suites } : {}),
    ...(local ? { localOnlyAgents: typeof local === 'function' ? local() : local } : {}),
    roster: mergeRoster(this.registry().agents),
    closing, ...(evidence ? { campSuite: evidence } : {}), dryRun, ...(expectedHead ? { expectedHead } : {}),
    wakeCardIds: this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg))
  };
}



/** The child's ASK ME and log calls from landAndPush, filed here in the order it made them. */
export function replayLand(this: HiveManager, calls: FfMergeEval['land']): void {
  const land = this.ffDeps().land;
  for (const c of calls) {
    try { if (c.kind === 'ask') land?.ask(c.question, c.cardId, c.scope); else land?.log(c.entry); } catch (e) { console.error('[merge eval] land replay', e); }
  }
}



/** handleHarnessFfMerge for an async caller: in the child, in place when the child cannot run it. */
export async function ffMergeOffMain(this: HiveManager, sender: string, msg: HiveMessage, tasks: readonly unknown[], closing: boolean, evidence: CampSuiteEvidence | undefined, dryRun: boolean, expectedHead?: string): Promise<HarnessFfMergeOutcome | null> {
  const inPlace = (): HarnessFfMergeOutcome | null => {
    const roster = mergeRoster(this.registry().agents);
    return handleHarnessFfMerge(sender, msg, tasks, this.ffDeps(), roster, closing, evidence, dryRun, expectedHead, this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg)));
  };
  if (this.ffEvalInPlace()) return inPlace();
  try {
    const v = await this.mergeEval.ffMerge(this.ffMergeInput(sender, msg, tasks, closing, evidence, dryRun, expectedHead));
    this.replayLand(v.land);
    return v.result;
  } catch (e) {
    this.appendLog({ kind: 'merge-eval-child-failed', branch: null, reason: e instanceof Error ? e.message.split('\n')[0] : String(e) });
    return inPlace();
  }
}



/** prepareQueuedCampSuite in the child; in place with a fake git or when the child cannot run it. */
export async function prepareSuiteOffMain(this: HiveManager, plan: QueuedCampSuite, workerIdle?: () => boolean): Promise<ReturnType<typeof prepareQueuedCampSuite>> {
  // Card 491: the parent only reads the refs already on disk (no network on Camp's main process); the child fetches and syncs, and a held target it reports is mailed here, where the episode's log rows are.
  const upstreamDeps = targetUpstreamDeps.call(this, plan.repo, plan.target);
  const cached = gateTargetUpstream(plan.repo, plan.target, upstreamDeps, { fetch: false });
  const heldEvidence = (held: TargetHeld, reason: string) => {
    reportHeldTarget.call(this, held);
    return { ...plan, rebaseFailure: reason, targetHeld: held };
  };
  if (!cached.proceed && cached.held) return heldEvidence(cached.held, cached.reason ?? `Target ${plan.target} is held.`);
  const settle = (r: ReturnType<typeof prepareQueuedCampSuite>) => ('targetHeld' in r && r.targetHeld ? heldEvidence(r.targetHeld, r.rebaseFailure) : r);
  if (this.ffEvalInPlace()) return settle(prepareQueuedCampSuite(plan, this.ffMergeDeps?.git, workerIdle, upstreamDeps, { fetch: false }));
  try {
    return settle(await this.mergeEval.prepareSuite({ plan, ...(workerIdle ? { workerIdle: workerIdle() } : {}) }));
  } catch (e) {
    this.appendLog({ kind: 'merge-eval-child-failed', branch: plan.branch, reason: e instanceof Error ? e.message.split('\n')[0] : String(e) });
    return settle(prepareQueuedCampSuite(plan, this.ffMergeDeps?.git, workerIdle, upstreamDeps, { fetch: false }));
  }
}



/** The router's gate for a done bound for autoFfMergeOnDone: 'pending' while its evaluation runs in the child (the
 *  done stays in the outbox, as a done's typecheck does), 'ready' once it settled (the next autoFfMergeOnDone takes
 *  it), 'inline' when autoFfMergeOnDone evaluates in place (a fake git, no child, or not a worker's done). */
export function ffMergeGate(this: HiveManager, full: string, msg: HiveMessage, evidence: CampSuiteEvidence | undefined, dryRun = !!this.mergeReviewer): 'pending' | 'ready' | 'inline' {
  const reg = this.registry();
  if (msg.act !== 'done' || msg.from === reg.godId || reg.agents[msg.from]?.isGod || !isBossMailTarget(msg.to, reg.godId ?? 'god')) return 'inline';
  const run = this.ffEvals.get(full);
  if (run && !run.settled) return 'pending';
  if (run) {
    this.ffEvals.delete(full);
    if (!run.value) {
      this.appendLog({ kind: 'merge-eval-child-failed', branch: null, reason: run.error ?? 'no result' });
      return 'inline';
    }
    this.replayLand(run.value.land);
    this.presetFfResult = { result: run.value.result };
    return 'ready';
  }
  if (this.ffEvalInPlace()) return 'inline';
  this.openLedgerBatch();
  if (!ffMergeRunsGit(msg.from, msg, this.ledgerBatch?.tasks ?? [], this.ffRepoDeps(), this.wakeCardsForDone(msg.from, msg, this.writtenAtOf(msg)))) return 'inline';
  // Each queued request holds the whole ledger until the child reads it; a done past the limit starts on the pass a settle triggers.
  if ([...this.ffEvals.values()].filter((e) => !e.settled).length >= FF_EVALS_IN_FLIGHT) return 'pending';
  const entry: FfEvalRun = { settled: false, done: Promise.resolve() };
  this.ffEvals.set(full, entry);
  const root = this.root();
  entry.done = this.mergeEval.ffMerge(this.ffMergeInput(msg.from, msg, this.ledgerBatch?.tasks ?? [], false, evidence, dryRun))
    .then((v) => { entry.value = v; }, (e: unknown) => { entry.error = e instanceof Error ? e.message.split('\n')[0] : String(e); })
    .finally(() => {
      entry.settled = true;
      if (this.root() === root && this.ffEvals.get(full) === entry) try { this.routeOnce(); } catch (e) { console.error('[merge eval] route', e); }
    });
  return 'pending';
}



/** Card 2235: Camp files the weekly engine ledger ask itself, one card per week (id
 *  engine-ledger-<date>) for the Boss: a decision lands derived-blocked on ASK ME, a result
 *  lands closed on the Results tab, so neither wakes anyone. Skips while an earlier one is open. */
export function fileEngineLedgerAsk(this: HiveManager, text: string, nowMs: number, input: Omit<EngineLedgerAskInput, 'openAskExists'>): EngineLedgerAsk['action'] {
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  const openAskExists = ledger.some((t) => typeof t?.id === 'string' && t.id.startsWith(ENGINE_LEDGER_CARD_PREFIX) && hasOpenAsk(t));
  const sinceMs = nowMs - LEDGER_WEEK_MS;
  let costText = '';
  const hiveRoot = this.root();
  try { if (hiveRoot) costText = readFileSync(join(hiveRoot, 'cost-ledger.jsonl'), 'utf8'); } catch { /* no ledger yet: no Tokens column */ }
  const focusMd = focusTimeTable(ledger, { sinceMs, tokens: focusTokens(ledger, costText, sinceMs, agentIdMapper(this.root())) });
  const ask = engineLedgerAsk(text, nowMs, { ...input, openAskExists, focusMd });
  if (ask.action === 'skip') { this.appendLog({ kind: 'engine-ledger-ask', action: 'skip' }); return 'skip'; }
  const now = new Date(nowMs).toISOString();
  let id = `${ENGINE_LEDGER_CARD_PREFIX}${now.slice(0, 10)}`;
  for (let n = 2; ledger.some((t) => t?.id === id); n++) id = `${ENGINE_LEDGER_CARD_PREFIX}${now.slice(0, 10)}-${n}`;
  const card = {
    id, title: 'Weekly engine ledger', assignee: this.registry().godId ?? 'god', project: 'PokeCamp',
    status: 'todo', dependsOn: [], priority: DEFAULT_PRIORITY, createdAt: now
  } as HiveTask;
  const body = ask.action === 'decision'
    ? { id, humanQAAppend: { q: ask.questionMd, answers: ask.answers } }
    : { id, resultsAppend: { text: ask.questionMd, label: 'check' }, status: 'done', merge: false };
  const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: [card], now, body });
  const ok = p.ok && p.kind === 'patch' && this.addTask({ ...card, ...(p.patch as Partial<HiveTask>) });
  this.appendLog({ kind: 'engine-ledger-ask', action: ask.action, id, ...(ok ? {} : { error: p.ok ? 'could not add the card' : p.reason }) });
  return ask.action;
}


/** Card 2232: the ASK ME and log sinks of every merge route's landAndPush. Reuse an open question for a repeated failure. */
/** Card 491: the newest target-upstream row for repo+target. The rows are read from log.jsonl, so a held episode survives a restart. */
const targetUpstreamRowsByHive = new WeakMap<object, Map<string, TargetUpstreamRow>>();
const upstreamKey = (repo: string, target: string) => `${repo}\n${target}`;
export function lastTargetUpstreamRow(this: HiveManager, repo: string, target: string): TargetUpstreamRow | undefined {
  const cached = targetUpstreamRowsByHive.get(this)?.get(upstreamKey(repo, target));
  if (cached) return cached;
  const root = this.root();
  if (!root) return undefined;
  const rows = logRows(root).rows(TARGET_UPSTREAM_KIND) as unknown as readonly TargetUpstreamRow[];
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].repo === repo && rows[i].target === target) return rows[i];
  return undefined;
}
export function recordTargetUpstreamRow(this: HiveManager, row: TargetUpstreamRow): void {
  let rows = targetUpstreamRowsByHive.get(this);
  if (!rows) { rows = new Map(); targetUpstreamRowsByHive.set(this, rows); }
  rows.set(upstreamKey(row.repo, row.target), row);
  this.appendLog({ ...row } as Record<string, unknown>);
}
export function targetUpstreamDeps(this: HiveManager, repo: string, target: string): UpstreamGateDeps {
  return { lastRow: () => lastTargetUpstreamRow.call(this, repo, target), log: (row) => recordTargetUpstreamRow.call(this, row) };
}
/** One Boss mail per held episode (the dedupe is the log row, see reportTargetHeld). */
export function reportHeldTarget(this: HiveManager, held: TargetHeld): boolean {
  return reportTargetHeld(held, {
    lastRow: () => lastTargetUpstreamRow.call(this, held.repo, held.target),
    send: (text) => { this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: 'Merge target held', body: text }, 'harness'); },
    log: (row) => recordTargetUpstreamRow.call(this, row),
  }).handled;
}

export function landDeps(this: HiveManager): LandDeps {
  const mailBoss = (question: string, cardId: string | undefined, land: LandScope | undefined): void => {
    const key = `${cardId ?? ''}\n${question.split('\n', 1)[0]}`;
    if (this.pushFailMailed.has(key)) return;
    this.pushFailMailed.set(key, land ? landScopeKey(land) : '');
    this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: 'Push failed after a merge', body: question }, 'harness');
  };
  return {
    // Card 491: only a diverged target is the Boss's exception; other push failures stay Lime's ASK ME.
    held: (h) => reportHeldTarget.call(this, h),
    log: (e) => {
      if (e.kind === 'rule-check-skipped') { logRuleSkip(this, e); return; }
      if (e.state === 'pushed') {
        const pushed = landScopeKey(e);
        for (const [key, scope] of this.pushFailMailed) if (scope === pushed) this.pushFailMailed.delete(key);
      }
      this.appendLog({ ...e });
    },
    ask: (question, cardId, land) => {
      const ledger = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
      const card = cardId ? (ledger as HiveTask[]).find((t) => t?.id === cardId) : undefined;
      if (!cardId || !card) { mailBoss(question, cardId, land); return; }
      const firstLine = question.split('\n', 1)[0];
      if (Array.isArray(card.humanQA) && card.humanQA.some((ask) =>
        typeof ask?.q === 'string' && ask.q.split('\n', 1)[0] === firstLine && hasOpenAsk({ humanQA: [ask] }))) return;
      const q = `${question}\n\nAnswer "Pushed" once the upstream is fixed and pushed, or "Leave local" to keep it unpushed.`;
      const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: cardId, humanQAAppend: { q, answers: [...PUSH_ASK_ANSWERS] } } });
      if (!p.ok || p.kind !== 'patch' || !this.patchTask(cardId, p.patch as Partial<Omit<HiveTask, 'id'>>)) mailBoss(question, cardId, land);
    }
  };
}



/** Lands a merged target on every route: push (never forced), log, ASK ME on failure. */
export function landPush(this: HiveManager, route: Parameters<typeof landAndPush>[0]['route'], repo: string, target: string, head: string, cardId?: string, deferAsk = false): LandOutcome {
  const deps = this.landDeps();
  return landAndPush({ route, repo, target, head, cardId }, deferAsk ? { ...deps, ask: (q, c, l) => { this.deferredAsks.push(q, c, l); } } : deps);
}


/** The ASK ME of a push that failed while its card was still closing: filed after the close patch lands, so it is not overwritten. */
export function flushDeferredAsks(this: HiveManager): void {
  if (this.ledgerBatch) {
    this.ledgerBatch.flushDeferredAsks = true;
    return;
  }
  for (const err of this.deferredAsks.flush(this.landDeps().ask)) {
    this.appendLog({ kind: 'deferred-ask-failed', error: err instanceof Error ? err.message : String(err) });
  }
}
