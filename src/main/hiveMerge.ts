// HiveManager: approved merge, rebase timers, ff-merge wiring and gate holds (moved unchanged).
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { APPROVED_REBASE_TIMEOUT_MS, type ApproveAction, MAX_REBASE_ROUNDS, type MergeAttempt, type ReviewLookup, type SettledAttempt, approveLeadNote, attemptApprovedMerge, bossExceptionNote, classifyApproveAnswer, limeApprovalFor, mergedWorkerBody, mergedWorkerMailNeeded, pushedText, rebaseRequestBody, rebaseTimeoutReason } from './approvedMerge';
import type { CampSuiteEvidence, CampSuitePlan, CampSuiteResult } from './campMergeSuite';
import { DEFAULT_PRIORITY, TASK_PRIORITIES, priorityRank } from '../shared/taskPriority';
import { type EngineLedgerAsk, type EngineLedgerAskInput, engineLedgerAsk } from './engineLedger';
import type { FfMergeEval, FfMergeInput } from './mergeEvalHost';
import type { GateHold } from './gateHolds';
import { type HarnessFfMergeDeps, type HarnessFfMergeOutcome, type QueuedCampSuite, defaultGit, ffMergeRunsGit, handleHarnessFfMerge, patchKeyOf, prepareQueuedCampSuite } from './harnessFfMerge';
import { type LandDeps, type LandOutcome, type LandScope, landAndPush } from './mergeLandPush';

/** One string per repo and target, so a push clears only the Boss-mail dedupe of failures on that pair. */
const landScopeKey = (s: LandScope): string => `${s.repo}\n${s.target}`;
import type { PushOutcome } from './pushTarget';
import { SUITE_LOCK_NOTICE_MS } from './suiteLock';
import { approveAsked, askedApproveAction } from '../shared/approveAsked';
import { asyncGit } from './gateConflict';
import { bisectGtBatch, chainGtCandidate, gtTreeOf } from './gtMergeSuite';
import { existsSync, readFileSync } from 'node:fs';
import { gateResolutionsOf, withGateResolution } from './gateResolution';
import { hasOpenAsk } from '../shared/openAsk';
import { infraCauseOf } from './hiveInfraHold';
import { isBossMailTarget } from './bossMail';
import { join } from 'node:path';
import { mergeProjects } from './workspacePaths';
import { planTaskMessage } from './taskPatch';
import { raceDeadline } from './jobDeadline';
import { reviewCardBrief } from './mergeReview';
import { spawnSync } from 'node:child_process';
import { tokensError, tokensHasApproval, tokensMovedSinceAsk, tokensNetHigher, tokensReviewText } from '../shared/closeFields';
import { BATCH_DECLINED_TIPS_KEPT, CAMP_BATCH_RUNS_MAX, ENGINE_LEDGER_CARD_PREFIX, FF_EVALS_IN_FLIGHT, GT_BATCH_VERDICT_MAX, SAVED_GREEN_SUITES_KEPT, UNRUNNABLE_REVIEW_RETRY_MS, type FfEvalRun, type HiveMessage, type HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';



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
  const r = this.ffMergeDeps?.git ? this.ffMergeDeps.git(plan.repo, args) : spawnSync('git', ['-C', plan.repo, ...args], { encoding: 'utf8' });
  const tree = r.status === 0 ? (r.stdout ?? '').trim() : '';
  return tree ? `${plan.repo}\0${plan.base}\0${tree}` : undefined;
}



export function loadSavedGreenSuites(this: HiveManager): Record<string, { line: string; at: string }> {
  if (this.savedGreenSuites) return this.savedGreenSuites;
  const file = this.savedGreenSuitesFile();
  let rows: Record<string, { line: string; at: string }> = {};
  try { if (file && existsSync(file)) rows = JSON.parse(readFileSync(file, 'utf8')) as typeof rows; } catch (e) {
    this.appendLog({ kind: 'suite-green-load-failed', file, reason: String(e) });
  }
  return this.savedGreenSuites = rows && typeof rows === 'object' ? rows : {};
}



export function savedGreenLine(this: HiveManager, plan: CampSuitePlan): string | undefined {
  const key = this.savedGreenKey(plan);
  const line = key ? this.loadSavedGreenSuites()[key]?.line : undefined;
  return typeof line === 'string' && line ? line : undefined;
}



export function saveGreenSuite(this: HiveManager, plan: CampSuitePlan, line: string, head?: { branch: string; cardId?: string }): void {
  const key = this.savedGreenKey(plan);
  const file = this.savedGreenSuitesFile();
  if (!key || !file) return;
  // Card 931: a row by base and branch head too, so a replay at the same head on the same target merges on this green.
  const byHead = head ? this.greenHeadRow(plan, head.branch, head.cardId, line) : undefined;
  const rows: Record<string, { line: string; at: string }> = { ...this.loadSavedGreenSuites(), [key]: { line, at: new Date().toISOString() } };
  if (byHead) { delete rows[byHead[0]]; rows[byHead[0]] = byHead[1]; }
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
  if (!file || !existsSync(file)) return;
  try { this.gateHolds.load(JSON.parse(readFileSync(file, 'utf8')) as Record<string, GateHold>); } catch (e) {
    this.appendLog({ kind: 'gate-hold-load-failed', file, reason: String(e) });
  }
}



export function saveGateHolds(this: HiveManager): void {
  const file = this.gateHoldsFile();
  if (file) this.atomicWriteJson(file, this.gateHolds.snapshot());
}



/** The gate judged the done, or its file is gone: the hold row ends. */
export function endGateHold(this: HiveManager, full: string, state: 'released' | 'dropped', why?: string): void {
  this.loadGateHolds();
  const row = this.gateHolds.get(full);
  if (!this.gateHolds.end(full)) return;
  this.saveGateHolds();
  this.appendLog({ kind: 'gate-hold', state, path: full, ...(row?.cardId ? { id: row.cardId } : {}), branch: row?.branch ?? '', attempts: row?.attempts ?? 0, ...(why ? { reason: why } : {}) });
}



/** True while a held done waits for its retry. Rows whose file is gone end here. */
export function gateHoldWaits(this: HiveManager, full: string): boolean {
  const row = this.gateHolds.get(full);
  if (!row) return false;
  if (!existsSync(full)) { this.endGateHold(full, 'dropped', 'done file gone'); return false; }
  const wasHeld = row.state === 'held';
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



/** The waiting job to run next: a card other open cards depend on first, then by card priority (next, high, medium, low; a job with no card counts as the default), oldest first within each class. */
export function nextCampSuiteJob(this: HiveManager, gtLane: boolean): { run: () => Promise<void> } | undefined {
  const lane = this.campSuiteJobs.filter((job) => !!job.gtRepo === gtLane);
  if (!lane.length) return undefined;
  // A batch's cached verdicts hold only while its passed dones land back to back in batch order: anything merged between them changes their trees and costs each a full suite.
  const order = this.batchLandingOrder.get(gtLane);
  while (order?.length) {
    const job = lane.find((j) => j.branch === order[0]);
    order.shift();
    if (!job) continue;
    this.campSuiteJobs.splice(this.campSuiteJobs.indexOf(job), 1);
    const jumped = lane.indexOf(job);
    if (jumped > 0) this.appendLog({ kind: 'suite-promoted', branch: job.branch, target: job.target, position: job.position, jumped, reason: 'batch-order', ...(job.agentId ? { agentId: job.agentId } : {}), ...(job.cardId ? { card: job.cardId } : {}) });
    return job;
  }
  let depended = new Set<string>();
  const priority = new Map<string, unknown>();
  try {
    for (const t of (this.readLedger() ?? []) as HiveTask[]) {
      if (t?.id) priority.set(t.id, t.priority);
      if (t?.status === 'done' || !Array.isArray(t?.dependsOn)) continue;
      for (const id of t.dependsOn) depended.add(id);
    }
  } catch { depended = new Set(); priority.clear(); }
  const rank = (job: { cardId?: string }): number =>
    (job.cardId && depended.has(job.cardId) ? 0 : TASK_PRIORITIES.length) + priorityRank(job.cardId ? priority.get(job.cardId) : undefined);
  let best = 0;
  for (let i = 1; i < lane.length; i++) {
    if (rank(lane[i]) < rank(lane[best])) best = i;
  }
  const picked = lane[best];
  this.campSuiteJobs.splice(this.campSuiteJobs.indexOf(picked), 1);
  // Every job before it in the FIFO is still waiting, so `jumped` is how many older jobs it ran ahead of.
  if (best > 0) this.appendLog({ kind: 'suite-promoted', branch: picked.branch, target: picked.target, position: picked.position, jumped: best, ...(picked.agentId ? { agentId: picked.agentId } : {}), ...(picked.cardId ? { card: picked.cardId } : {}) });
  return picked;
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
export function returnDeclinedToPool(this: HiveManager, d: { branch: string; reason: string; cardId?: string; head?: string; failing?: readonly string[]; repo?: string }, worker: string): boolean {
  const card = d.cardId ? this.cardRecord(d.cardId) as HiveTask | null : null;
  if (!card || card.assignment !== 'pool' || card.assignee !== worker || card.status === 'done') return false;
  const failing = (d.failing ?? []).filter((f) => f.length > 0);
  const note = `Camp gate declined ${d.branch}${d.head ? ` at ${d.head.slice(0, 8)}` : ''}: ${d.reason}`;
  const patch: Partial<HiveTask> = {
    preferredAssignee: worker, review: undefined, verifying: undefined,
    ...(failing.length && d.head && d.repo ? { suiteDecline: { repo: d.repo, branch: d.branch, head: d.head, failing, reason: d.reason, at: new Date().toISOString() } } : {})
  };
  if (!this.requeuePoolCard(card.id, note, patch)) return false;
  this.appendLog({ kind: 'suite-decline-pooled', id: card.id, branch: d.branch, agentId: worker, ...(failing.length ? { failing } : {}) });
  return true;
}



/** One WWR gate run under its bound; the run is aborted when the bound passes. */
export async function runGtGate(this: HiveManager, plan: CampSuitePlan): Promise<CampSuiteResult> {
  const abort = new AbortController();
  try {
    return await raceDeadline(this.gtSuiteRunner(plan, { signal: abort.signal }), this.gtSuiteJobBoundMs, 'WWR gate');
  } catch (error) {
    abort.abort();
    throw error;
  }
}



/** The gate verdict for the WWR job at the head of the queue (see batchedGateResult). */
export async function gtQueuedResult(this: HiveManager, plan: QueuedCampSuite, fresh: CampSuitePlan, cardId?: string, headBefore?: string): Promise<CampSuiteResult> {
  return batchedGateResult.call(this, plan, fresh, { runGate: (candidate) => this.runGtGate(candidate), gtLane: true, logKind: 'gt-batch-gate', usedKind: 'gt-batch-verdict-used', cardId, headBefore });
}



let batchSeq = 0;

/** The gate verdict for the job at the head of a lane's queue. With other dones for the same repo and target waiting
 *  behind it in the same lane, one gate runs on all of them combined and only a red one bisects (bisectGtBatch); each
 *  covered done then takes its verdict by candidate tree when its own job runs, and runs its own gate if its tree differs. */
export async function batchedGateResult(this: HiveManager, plan: QueuedCampSuite, fresh: CampSuitePlan, lane: { runGate: (candidate: CampSuitePlan) => Promise<CampSuiteResult>; gtLane: boolean; logKind: string; usedKind: string; cardId?: string; headBefore?: string }): Promise<CampSuiteResult> {
  const git = this.ffMergeDeps?.git ?? defaultGit;
  const verdictKey = (tree: string): string => `${plan.repo}\0${tree}`;
  const laneKey = lane.gtLane ? 'gt' : 'camp';
  // What the batch that covered this done expected at its turn (card 931): read, not consumed, so a retry says why again.
  const expected = this.gtBatchExpect.get(`${laneKey}\0${plan.repo}\0${plan.branch}`);
  const ownTree = this.gtBatchVerdicts.size || expected ? gtTreeOf(plan.repo, fresh.candidate, git) : null;
  const covered = ownTree ? this.gtBatchVerdicts.get(verdictKey(ownTree)) : undefined;
  if (ownTree && covered) {
    this.gtBatchVerdicts.delete(verdictKey(ownTree));
    this.appendLog({ kind: lane.usedKind, branch: plan.branch, target: plan.target, ok: covered.ok });
    return covered;
  }
  if (expected) this.appendLog({ kind: `${laneKey}-batch-verdict-missed`, branch: plan.branch, target: plan.target, reason: this.batchVerdictMissReason(plan.repo, plan.target, plan.branch, expected, lane.headBefore) });
  // A green done waiting on its reviewer opens a review card instead of merging, so every cached prefix verdict that
  // includes it misses. Such a done runs alone at the head and goes after every done that merges at once in a batch.
  const reviewBound = (cardId: string | undefined): boolean => this.reviewWaitingOnMerge(cardId) && !this.reviewerPassedAtTip(cardId);
  if (reviewBound(lane.cardId)) return lane.runGate(fresh);
  type Item = { branch: string; tip: string };
  const own: Item = { branch: plan.branch, tip: fresh.candidate };
  // A done whose batch verdict missed re-gates only with the dones that batch accepted and that are still queued at the
  // tip it judged: the rest of the queue has no verdict to protect, and batching it again re-bisects the whole queue.
  const sibling = (branch: string, tip: string): boolean => {
    if (!expected) return true;
    const theirs = this.gtBatchExpect.get(`${laneKey}\0${plan.repo}\0${branch}`);
    return !!theirs && theirs.batch === expected.batch && theirs.accepted && theirs.tip === tip;
  };
  const queued = this.campSuiteJobs.filter((j) => j.repo === plan.repo && !!j.gtRepo === lane.gtLane && j.target === plan.target && j.branch !== plan.branch)
    .map((j) => ({ branch: j.branch, tip: git(plan.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${j.branch}^{commit}`]).stdout.trim(), held: reviewBound(j.cardId) }))
    .filter((item, i, all) => item.tip && all.findIndex((o) => o.branch === item.branch) === i && sibling(item.branch, item.tip));
  // A tip a batch already declined would only fail again and spend a bisect run; its own job still judges it.
  const knownRed = queued.filter((item) => this.batchDeclinedTips.has(verdictKey(item.tip)));
  if (knownRed.length) {
    this.appendLog({ kind: `${lane.logKind}-skip-declined`, target: plan.target, branches: knownRed.map((item) => item.branch) });
    queued.splice(0, queued.length, ...queued.filter((item) => !knownRed.includes(item)));
  }
  const waiting: Item[] = [...queued.filter((item) => !item.held), ...queued.filter((item) => item.held)].map(({ branch, tip }) => ({ branch, tip }));
  if (!waiting.length) return lane.runGate(fresh);

  const testedTree = new Map<CampSuiteResult, string>();
  /** The bisect asks again for a group it already gated (the first half alone, then on top of nothing new). */
  const byTree = new Map<string, CampSuiteResult>();
  let green: Extract<CampSuiteResult, { ok: true }> | null = null;
  let runs = 0;
  const outcome = await bisectGtBatch<Item>([own, ...waiting], async (group) => {
    const combined = chainGtCandidate(plan.repo, fresh.base, group.map((item) => item.tip), git);
    if (!combined) return { ok: false, reason: `${group[group.length - 1].branch} does not merge cleanly into the batch candidate`, failing: [] };
    const known = byTree.get(combined.tree);
    if (known) return known;
    runs++;
    const result = await lane.runGate({ repo: plan.repo, base: fresh.base, candidate: combined.commit });
    byTree.set(combined.tree, result);
    testedTree.set(result, combined.tree);
    if (result.ok) green = result;
    return result;
  }, () => runs < CAMP_BATCH_RUNS_MAX);
  // Every verdict this batch records must survive until its done's job runs.
  const keep = Math.max(GT_BATCH_VERDICT_MAX, outcome.accepted.length + outcome.declined.length);
  const remember = (tree: string, verdict: CampSuiteResult): void => {
    this.gtBatchVerdicts.delete(verdictKey(tree));
    this.gtBatchVerdicts.set(verdictKey(tree), verdict);
    while (this.gtBatchVerdicts.size > keep) this.gtBatchVerdicts.delete(this.gtBatchVerdicts.keys().next().value as string);
  };
  const markDeclined = (tip: string): void => {
    this.batchDeclinedTips.delete(verdictKey(tip));
    this.batchDeclinedTips.add(verdictKey(tip));
    while (this.batchDeclinedTips.size > BATCH_DECLINED_TIPS_KEPT) this.batchDeclinedTips.delete(this.batchDeclinedTips.values().next().value as string);
  };
  const greenLine = (green as Extract<CampSuiteResult, { ok: true }> | null)?.line ?? '';
  const batchLine = outcome.accepted.length > 1 ? `${greenLine} (one gate on ${outcome.accepted.length} queued dones combined: ${outcome.accepted.map((item) => item.branch).join(', ')})` : greenLine;
  let ownVerdict: CampSuiteResult | undefined;
  outcome.accepted.forEach((item, i) => {
    if (item === own) { ownVerdict = { ok: true, line: batchLine }; return; }
    // The done lands on top of the accepted ones before it, so that prefix is the tree its own job will see.
    const prefix = chainGtCandidate(plan.repo, fresh.base, outcome.accepted.slice(0, i + 1).map((o) => o.tip), git);
    if (prefix) remember(prefix.tree, { ok: true, line: batchLine });
  });
  const ordered = new Set<Item>(outcome.accepted);
  for (const { item, result } of outcome.declined) {
    if (item === own) { ownVerdict = result; continue; }
    const tree = testedTree.get(result);
    // A batch conflict or a gate that could not verify proves nothing about the done alone: its own job decides.
    if (tree && !result.ok && result.failing.length) { remember(tree, result); ordered.add(item); markDeclined(item.tip); }
  }
  // Each covered done's turn, as the verdict assumes it: its tip, and the passed dones before it landed on this base.
  const batch = ++batchSeq;
  for (const item of [own, ...waiting]) {
    if (item === own || !ordered.has(item)) continue;
    const before = [own, ...waiting].slice(0, [own, ...waiting].indexOf(item)).filter((o) => outcome.accepted.includes(o));
    this.gtBatchExpect.set(`${laneKey}\0${plan.repo}\0${item.branch}`, { tip: item.tip, base: fresh.base, priorTips: before.map((o) => o.tip), batch, accepted: outcome.accepted.includes(item) });
  }
  // Batch order, not acceptance order: a declined done's verdict is on the passed dones before it plus itself.
  this.batchLandingOrder.set(lane.gtLane, [own, ...waiting].filter((item) => item !== own && ordered.has(item)).map((item) => item.branch));
  this.appendLog({ kind: lane.logKind, target: plan.target, branches: [own, ...waiting].map((item) => item.branch), runs, ...(expected ? { regate: 'batch-siblings' } : {}), accepted: outcome.accepted.map((item) => item.branch), declined: outcome.declined.map(({ item }) => item.branch), ...(outcome.unjudged.length ? { unjudged: outcome.unjudged.map((item) => item.branch) } : {}) });
  return ownVerdict ?? lane.runGate(fresh);
}



/** Logs a gate suite run that waited on the host suite lock, or ran without it. */
export function logSuiteLock(this: HiveManager, card: string | null, lock: { held: boolean; waitedMs: number }): void {
  if (lock.held && lock.waitedMs < SUITE_LOCK_NOTICE_MS) return;
  this.appendLog({ kind: 'suite-lock', card, held: lock.held, waitedMs: lock.waitedMs });
}



/** A prepare that stopped on a real conflict gets it resolved here, on a scratch copy, before the suite runs: a resolver and a
 *  reviewer subagent started by the gate, no trip through the card system. A resolution the card already holds for these exact
 *  tips is reused (a restart between resolution and merge). Anything else returns the original failure with the reason added,
 *  so the existing send-back runs unchanged. */
export async function resolveConflictAtGate(this: HiveManager, plan: QueuedCampSuite, prepared: ReturnType<typeof prepareQueuedCampSuite>, cardId: string | undefined, agentId?: string): Promise<ReturnType<typeof prepareQueuedCampSuite>> {
  if (!('rebaseFailure' in prepared) || !prepared.conflict) return prepared;
  const { repo, target, branch } = plan;
  const startedAt = Date.now();
  const files = prepared.conflict.files;
  const who = { branch, target, ...(cardId ? { card: cardId } : {}), ...(agentId ? { agentId } : {}) };
  const declined = (reason: string, durationMs = Date.now() - startedAt): CampSuiteEvidence => {
    this.appendLog({ kind: 'gate-conflict-failed', ...who, files, durationMs, reason });
    const { conflict: _spent, ...rest } = prepared;
    return { ...rest, rebaseFailure: `${prepared.rebaseFailure} Camp tried to resolve the conflict at the gate and could not: ${reason}` };
  };
  const tip = async (ref: string): Promise<string> => (await asyncGit(repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])).stdout.trim();
  try {
    const [base, original] = await Promise.all([tip(`refs/heads/${target}`), tip(`refs/heads/${branch}`)]);
    if (!base || !original) return declined('could not read the branch and target tips');
    const held = gateResolutionsOf(cardId ? this.cardRecord(cardId) : null).find((r) => r.original === original && r.base === base);
    if (held && await tip(held.resolved)) {
      this.appendLog({ kind: 'gate-conflict-resolved', ...who, files: held.files, durationMs: Date.now() - startedAt, resolved: held.resolved, original, reused: true });
      return { repo, base, candidate: held.resolved, rebasedFrom: original, resolution: held };
    }
    const outcome = await this.gateConflictResolver({ repo, target, branch, base, original }, { git: asyncGit, agent: this.gateConflictAgent, now: Date.now });
    if (!outcome.ok) return declined(outcome.reason, outcome.durationMs);
    const resolution = outcome.plan.resolution;
    if (resolution) {
      this.appendLog({ kind: 'gate-conflict-resolved', ...who, files: resolution.files, durationMs: outcome.durationMs, rounds: outcome.rounds, resolved: resolution.resolved, original, verdict: resolution.verdict.why });
      if (cardId) {
        this.patchTask(cardId, { gateResolutions: withGateResolution(this.cardRecord(cardId), resolution) } as Partial<Omit<HiveTask, 'id'>>);
        try { this.appendCardNote(cardId, `Camp gate resolved a rebase conflict in ${resolution.files.join(', ')} when landing ${branch} onto ${target} (${resolution.resolved.slice(0, 8)} from ${original.slice(0, 8)}); a reviewer subagent passed the resolution and the suite ran on it. Your branch ref is unchanged and the resolved commits are what landed.`); } catch { /* the log and the record say it */ }
      }
    }
    return outcome.plan;
  } catch (error) {
    return declined(error instanceof Error ? error.message : String(error));
  }
}



/** A verdict of ok:false with no failing test names is runCampMergeSuite saying it could not verify (leak, runner crash): with a hold available that is a gate failure, so it throws into the same path as a timeout. */
export function gateJudgment(this: HiveManager, result: CampSuiteResult, canHold: boolean): CampSuiteResult {
  if (canHold && !result.ok && result.failing.length === 0) throw new Error(result.reason);
  return result;
}



export function queueCampSuite(this: HiveManager, plan: QueuedCampSuite, isCurrent: () => boolean, onResult: (evidence: CampSuiteEvidence) => void | Promise<unknown>, workerIdle?: () => boolean, meta?: { agentId?: string; cardId?: string; full?: string; replay?: boolean }, prior?: CampSuiteEvidence, onGateFailure?: (message: string) => void): void {
  // A done's suite job names no card when its routing did not resolve one; the card that recorded this branch is still the card it is for (card 3625).
  const cardId = meta?.cardId ?? this.cardForSuiteBranch(plan.branch);
  const gtLane = plan.kind === 'GT';
  // Card 931: the queue place is kept for the same card at the same head (a re-queue) or a review replay.
  const position = this.noteSuiteQueued(plan, cardId, !!meta?.replay);
  if (meta?.full) this.suiteLandingCtx.set(meta.full, { gtLane, repo: plan.repo, target: plan.target, branch: plan.branch, ...(cardId ? { cardId } : {}), head: plan.candidate });
  const savedHead = meta?.replay ? this.savedGreenHead(plan, cardId) : undefined;
  if (savedHead && 'row' in savedHead) {
    // An accepted done replayed at the head and target its green suite ran on merges on that green, with no suite job;
    // the lane holds until its merge lands or is declined, as after a suite job.
    let release!: () => void;
    this.holdSuiteLaneFor(gtLane, new Promise<void>((r) => { release = r; }));
    this.appendLog({ kind: 'suite-queued', branch: plan.branch, target: plan.target, position, ...(meta?.agentId ? { agentId: meta.agentId } : {}), ...(cardId ? { card: cardId } : {}) });
    this.appendLog({ kind: 'suite-lane-held', ...(cardId ? { id: cardId } : {}), branch: plan.branch, via: 'saved-green' });
    const { row, base, head } = savedHead;
    const evidence: CampSuiteEvidence = { repo: plan.repo, base, candidate: row.candidate, ...(row.candidate !== head ? { rebasedFrom: head } : {}), result: { ok: true, line: row.line } };
    void Promise.resolve().then(() => (isCurrent() ? onResult(evidence) : undefined)).then(() => release(), (error) => { console.error('[camp auto-merge suite]', error); release(); });
    return;
  }
  const skipSavedGreen = !!savedHead;
  ++this.campSuitePending;
  this.appendLog({
    kind: 'suite-queued',
    branch: plan.branch,
    target: plan.target,
    position,
    ...(meta?.agentId ? { agentId: meta.agentId } : {}),
    ...(cardId ? { card: cardId } : {})
  });
  // Finish routing (including the merge) before the next job reads the target.
  const job = { cardId, position, branch: plan.branch, target: plan.target, ...(meta?.agentId ? { agentId: meta.agentId } : {}), repo: plan.repo, ...(plan.kind === 'GT' ? { gtRepo: plan.repo } : {}), run: async () => {
    try {
      if (!isCurrent()) return;
      const startedAt = Date.now();
      this.appendLog({ kind: 'suite-started', branch: plan.branch, target: plan.target, ...(meta?.agentId ? { agentId: meta.agentId } : {}) });
      let evidence: CampSuiteEvidence;
      let timedOut = false;
      let reused = false;
      let snapshotSetupMs: number | undefined;
      try {
        // The head before the job's rebase moves the ref: the batch expectation recorded it (card 931).
        const headBefore = this.gtBatchExpect.size ? (this.ffMergeDeps?.git ?? defaultGit)(plan.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${plan.branch}^{commit}`]).stdout.trim() : undefined;
        const fresh = await this.resolveConflictAtGate(plan, await this.prepareSuiteOffMain(plan, workerIdle, prior), cardId, meta?.agentId);
        const judged = 'rebaseFailure' in fresh || 'result' in fresh;
        const savedLine = judged || skipSavedGreen ? undefined : this.savedGreenLine(fresh);
        reused = savedLine !== undefined || ('result' in fresh && !('rebaseFailure' in fresh));
        const laneKey = plan.kind === 'GT' ? 'gt' : 'camp';
        const expected = savedLine !== undefined ? this.gtBatchExpect.get(`${laneKey}\0${plan.repo}\0${plan.branch}`) : undefined;
        if (expected) this.appendLog({ kind: `${laneKey}-batch-verdict-missed`, branch: plan.branch, target: plan.target, reason: this.batchVerdictMissReason(plan.repo, plan.target, plan.branch, expected, headBefore) });
        evidence = 'rebaseFailure' in fresh || 'result' in fresh
          ? fresh
          : savedLine !== undefined
          ? { ...fresh, result: { ok: true, line: savedLine } }
          : { ...fresh, result: this.gateJudgment(plan.kind === 'GT'
            ? await this.gtQueuedResult(plan, fresh, cardId, headBefore)
            : await this.batchedGateResult(plan, fresh, { gtLane: false, logKind: 'camp-batch-gate', usedKind: 'camp-batch-verdict-used', cardId, headBefore, runGate: async (candidate) => {
              const abort = new AbortController();
              try {
                return await raceDeadline(this.campSuiteRunner(candidate, { signal: abort.signal, onCoreBareRestored: (info) => this.appendLog({ kind: 'camp-suite-core-bare-restored', ...info }), onSnapshotSetup: ({ setupMs }) => { snapshotSetupMs = Math.max(snapshotSetupMs ?? 0, setupMs); }, onSuiteFlake: (flake) => this.appendLog({ kind: 'suite-flake', card: meta?.cardId ?? null, ...flake }), onSuiteLock: (lock) => this.logSuiteLock(meta?.cardId ?? null, lock) }), this.campSuiteJobBoundMs, 'Camp suite');
              } catch (error) {
                abort.abort();
                throw error;
              }
            } }), Boolean(onGateFailure)) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        timedOut = /timed out after/.test(message);
        evidence = { ...plan, rebaseFailure: `Camp suite preparation failed: ${message}` };
        if (onGateFailure) {
          // The gate could not judge the branch: the caller holds the done for a retry (or declines once the cap is spent).
          this.appendLog({ kind: 'suite-finished', branch: plan.branch, target: plan.target, durationMs: Date.now() - startedAt, outcome: timedOut ? 'timeout' : 'gate-failure', ...(meta?.agentId ? { agentId: meta.agentId } : {}) });
          if (timedOut) this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: `${plan.branch}: Camp suite timed out`, body: `${message}. The suite for ${plan.branch} onto ${plan.target} was abandoned so the queue can move on; the done is held for a retry.` }, 'harness');
          onGateFailure(message);
          return;
        }
        if (timedOut) this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: `${plan.branch}: Camp suite timed out`, body: `${message}. The suite for ${plan.branch} onto ${plan.target} was abandoned so the queue can move on; the worker was told to resend.` }, 'harness');
      }
      if (!reused && !('rebaseFailure' in evidence) && evidence.result.ok) this.saveGreenSuite(evidence, evidence.result.line, { branch: plan.branch, cardId });
      this.appendLog({ kind: 'suite-finished', branch: plan.branch, target: plan.target, durationMs: Date.now() - startedAt, outcome: timedOut ? 'timeout' : 'rebaseFailure' in evidence ? 'rebase-failure' : reused ? 'reused-green-evidence' : 'ran', ...(snapshotSetupMs === undefined ? {} : { snapshotSetupMs }), ...(meta?.agentId ? { agentId: meta.agentId } : {}), ...(!('rebaseFailure' in evidence) && !evidence.result.ok && evidence.result.messages?.length ? { red: evidence.result.messages } : {}) });
      if (cardId && plan.kind !== 'GT' && !reused && !('rebaseFailure' in evidence)) this.suiteRan(cardId, plan.branch, patchKeyOf(plan.repo, evidence.candidate, plan.target));
      // A landing wait (suiteLandingWait) holds the lane: the next job does not read the target until this merge lands or is declined.
      const landing = onResult(evidence);
      if (landing && typeof (landing as Promise<unknown>).then === 'function') this.holdSuiteLaneFor(gtLane, landing as Promise<unknown>);
    } finally {
      this.campSuitePending = Math.max(0, this.campSuitePending - 1);
    }
  } };
  // A kept queue place goes back where it was, not to the back.
  const at = this.campSuiteJobs.findIndex((j) => j.position > position);
  if (at < 0) this.campSuiteJobs.push(job); else this.campSuiteJobs.splice(at, 0, job);
  // Links are chained when jobs queue, so with a deep queue the next link is already waiting: it must look up the landing merges when it fires, not when it was chained,
  // and again after they settle, since a merge that started meanwhile holds the lane too.
  const landed = async (): Promise<void> => {
    for (;;) {
      const held = this.suiteLaneLanding.get(gtLane);
      await held;
      if (held === this.suiteLaneLanding.get(gtLane)) return;
    }
  };
  const link = (lane: Promise<unknown>) => lane.then(landed).then(() => this.nextCampSuiteJob(gtLane)?.run()).catch((error) => console.error('[camp auto-merge suite]', error));
  if (plan.kind === 'GT') this.gtSuiteLane = link(this.gtSuiteLane);
  else this.campSuiteLane = link(this.campSuiteLane);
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



export function armRebaseTimeout(this: HiveManager, cardId: string, requestedAt: string): void {
  this.clearRebaseTimeout(cardId);
  const wait = this.approvedMergeDeps.rebaseTimeoutMs ?? APPROVED_REBASE_TIMEOUT_MS;
  const since = Date.parse(requestedAt);
  const left = Number.isFinite(since) ? Math.max(0, since + wait - Date.now()) : wait;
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
    if (held) this.armRebaseTimeout(card.id, held.requestedAt ?? held.approvedAt);
  }
}



/** The wait for the worker's rebase done ran out: the Boss takes the merge over. A
 *  request made since (a later round) or a settled card leaves it alone. */
export function expireApprovedRebase(this: HiveManager, cardId: string, requestedAt: string, waitedMs: number): void {
  const card = (this.readLedger() ?? []).find((t) => !!t && typeof t === 'object' && (t as HiveTask).id === cardId) as HiveTask | undefined;
  const action = card?.approveAction;
  const held = action?.pendingRebase;
  if (!card || !action || !held || card.status === 'done' || (held.requestedAt ?? held.approvedAt) !== requestedAt) return;
  this.settleApprovedMerge(card, action, held.answer, { kind: 'exception', reason: rebaseTimeoutReason(card.assignee ?? '', waitedMs) });
}



/** Resolves once no approved-merge test run is in flight (tests and the Boss's fixtures wait on it). */
export async function approvedRunsIdle(this: HiveManager): Promise<void> {
  while (this.approvedRuns.size) await Promise.all([...this.approvedRuns.values()].map((r) => r.settled));
}



export function mergeApprovedCard(this: HiveManager, task: HiveTask, action: ApproveAction, answer: string): { assignee: string | null; boss: boolean } {
  task = this.recordLimeApproval(task, answer, action);
  // The code review is its own gate: Lime's yes is recorded, and the accept's replay lands the merge (limeApprovalCovers).
  if (this.reviewFlowOn() && !task.reviewPassed && this.openReviewCardsOf(task.id).length) {
    this.appendLog({ kind: 'approved-merge-awaits-review', id: task.id, branch: action.branch });
    return { assignee: null, boss: false };
  }
  const busy = this.approvedRuns.get(action.repo);
  // An infra-held retry behind a busy repo is not an attempt and mails nobody: the scan tries it again (card 5370).
  if (busy && action.infraHold) return { assignee: null, boss: false };
  if (busy) {
    this.mailBossAnswer(task, action.q ?? '', answer, `${action.target} is busy: the scoped tests for ${busy.cardId} are still running after a cherry-pick. ${task.id} stays as it is; approve again once that run settles.`);
    return { assignee: null, boss: true };
  }
  const tokensErr = task.project === 'PokeCamp' ? tokensError((task as { tokens?: unknown }).tokens) : undefined;
  const review = task.project === 'PokeCamp' && !tokensErr ? tokensReviewText((task as { tokens?: unknown }).tokens) : undefined;
  const attempt: MergeAttempt = task.project === 'PokeCamp' && !review
    ? { kind: 'exception', reason: `send the typed tokens field (patch_card tokens) before asking Lime for merge approval: ${tokensErr}` }
    : attemptApprovedMerge(action, action.pendingRebase?.patchIds, this.mergeReviewLookup(action.repo), gateResolutionsOf(task));
  if (attempt.kind === 'review-unrunnable' && action.infraHold) return this.holdInfraMerge(task, action, answer, 'review-service', 'review-wait', `review could not run: ${attempt.reason}`);
  if (attempt.kind === 'review-unrunnable') return this.holdForUnrunnableReview(task, action, answer, attempt.head, attempt.reason);
  if (attempt.kind === 'review-wait') return this.holdForMergeReview(task, action, answer, attempt.head);
  if (attempt.kind === 'review-blocked') return this.sendBackForMergeReview(task, action, answer, attempt.head, attempt.blocking);
  if (attempt.kind === 'tests-pending') return this.holdApprovedRun(task, action, answer, attempt.done, review);
  return this.settleApprovedMerge(task, action, answer, attempt, review);
}



export function mergeReviewLookup(this: HiveManager, repo: string): ReviewLookup | undefined {
  const reviewer = this.mergeReviewer;
  return reviewer ? (head) => reviewer.reviewStatus(repo, head) : undefined;
}



/** Lime approved a head whose merge review has not landed: nothing merges, the Boss hears once, and the merge
 *  is tried again when the review ends. */
export function holdForMergeReview(this: HiveManager, task: HiveTask, action: ApproveAction, answer: string, head: string): { assignee: string | null; boss: boolean } {
  const reviewer = this.mergeReviewer;
  if (!reviewer || this.reviewWaits.get(task.id) === head) return { assignee: null, boss: false };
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
  void reviewer.reviewBranch({ repo: action.repo, branch: action.branch, head, base: action.target, card: reviewCardBrief(task), ...(task && typeof task.id === 'string' ? { cardId: task.id } : {}) }).then(retry, retry);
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
    if (w.running || now - w.at < UNRUNNABLE_REVIEW_RETRY_MS) continue;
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
    void reviewer.reviewBranch({ repo: w.action.repo, branch: w.action.branch, head: w.head, base: w.action.target, ...(card ? { card: reviewCardBrief(card) } : {}), cardId: id }).then(done, done);
  }
}



/** The approved head has unresolved blocking merge review findings: nothing merges, and the card goes back to its worker. */
export function sendBackForMergeReview(this: HiveManager, task: HiveTask, action: ApproveAction, answer: string, head: string, blocking: string[]): { assignee: string | null; boss: boolean } {
  const worker = task.assignee ?? '';
  const subject = `Rework ${task.id}: blocking merge review findings`;
  const body = `Lime approved ${action.branch}, but its merge review found blocking issue(s) @ ${head.slice(0, 8)}, so the harness did not merge it:\n${blocking.join('\n')}`;
  const out = this.applyRework('harness', { id: 'merge-review', from: 'harness', to: worker, act: 'request', subject, body, rework: task.id, escalate: false, timestamp: new Date().toISOString() } as unknown as HiveMessage);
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
  const finish = (attempt: SettledAttempt): void => {
    // Settle against the card as it is now: the ledger may have moved while the run was going.
    const now = ((this.readLedger() ?? []) as unknown[]).find((t) => (t as HiveTask | null)?.id === task.id) as HiveTask | undefined ?? task;
    try {
      this.settleApprovedMerge(now, action, answer, attempt, review);
    } catch (e) {
      this.appendLog({ kind: 'approved-merge-exception', id: task.id, branch: action.branch, target: action.target, reason: `settling the test run threw: ${e instanceof Error ? e.message : String(e)}` });
    }
  };
  const settled = done
    .catch((e): SettledAttempt => ({ kind: 'exception', reason: `the scoped test run could not finish: ${e instanceof Error ? e.message : String(e)}` }))
    .then((attempt) => { this.approvedRuns.delete(repo); finish(attempt); });
  this.approvedRuns.set(repo, { cardId: task.id, settled });
  return { assignee: task.assignee ?? null, boss: true };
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
      if (typeof e?.q !== 'string' || typeof e.a !== 'string' || !approveAsked(t, e.q)) continue;
      const asked = askedApproveAction(t, e.q);
      // Same rule as the live answer route: a good on an ask whose tokens moved since it was posted is not recorded.
      if (asked && tokensMovedSinceAsk(asked.tokensAtAsk, tokens)) break;
      if (classifyApproveAnswer(e.a, !!asked) === 'approve') {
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



/** Writes the outcome of one approved-merge attempt to the card and mails whoever it
 *  concerns: the worker on a merge or a rebase request, the Boss on anything else. */
export function settleApprovedMerge(this: HiveManager, task: HiveTask, action: ApproveAction, answer: string, attempt: SettledAttempt, review?: string): { assignee: string | null; boss: boolean } {
  const assignee = task.assignee ?? '';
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
    if (p) this.patchTask(task.id, { ...p, approveAction: undefined, review: { requestedAt: now } });
    this.mailBossAnswer(task, q, answer, bossExceptionNote(action, reason), false, true);
    return { assignee: null, boss: true };
  };

  if (attempt.kind === 'exception') {
    // Card 5370: an infrastructure failure keeps Lime's approval; the scan retries it until the cap.
    const cause = infraCauseOf(attempt);
    if (cause) return this.holdInfraMerge(task, action, answer, cause, 'exception', attempt.reason);
    return exception(attempt.reason);
  }
  if (attempt.kind === 'needs-rebase') {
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
    const free = unavailable || busyOn ? this.freeWorkerFor(ledger as HiveTask[], task.id) : undefined;
    const owner = unavailable ? free?.id : busyOn ? free?.id ?? assignee : assignee;
    const notLive = free !== undefined && owner === free.id && !free.live;
    if (!owner) return exception(`${assignee} is unavailable and no free worker could take the rebase of ${action.branch} onto ${action.target}`);
    const lead = `Lime approved; the harness could not land ${action.branch} (${why}), so ${owner} rebases${owner !== assignee ? ` (moved from ${assignee}, who is ${busyOn ? `busy on ${busyOn}` : 'unavailable'})` : ''} and the harness retries the merge on the done`;
    if (!this.cardMove(task.id, `${lead}. Rebase ${action.branch} onto ${action.target} for ${task.id}: ${rebaseRequestBody(task, action, why)}`, { approveAction: { ...action, pendingRebase, infraHold: undefined }, ...(owner !== assignee ? { assignee: owner, assignment: 'manual' } : {}) })) return exception('the ledger refused the rebase bookkeeping');
    this.armRebaseTimeout(task.id, now);
    this.appendLog({ kind: 'approved-merge-rebase', id: task.id, branch: action.branch, target: action.target, attempts, why });
    this.mailBossAnswer(task, q, answer, `The harness could not land ${action.branch} on ${action.target}: ${why}. ${owner || 'The worker'} was asked to rebase${notLive ? ' but is not live, so it starts only when it next wakes' : ''}; the held merge retries on its done.`);
    return { assignee: owner, boss: true };
  }

  const sha = attempt.head.slice(0, 8);
  const picked = attempt.kind === 'merged' && attempt.mode === 'cherry-pick';
  const verb = picked ? `cherry-picked ${action.branch} onto ${action.target} (now ${sha}), scoped tests green`
    : attempt.kind === 'merged' ? `fast-forwarded ${action.target} to ${sha}` : `found ${action.branch} already in ${action.target} (${sha})`;
  const broken = attempt.worktreeProblem?.broken ? ` Worker worktree broken: ${attempt.worktreeProblem.detail}` : '';
  // The landed target goes to its upstream, never forced; a failure or a missing upstream is reported, not retried.
  const upstream = attempt.kind === 'already-merged' ? this.gitRead(action.repo, ['rev-parse', '--verify', `${action.target}@{upstream}`]) : undefined;
  const pushed = upstream?.status === 0 && upstream.stdout.trim() === attempt.head
    ? { push: 'up-to-date' as const } : this.pushApprovedTarget(task.id, action, attempt.head);
  const pushNote = ` ${pushedText(pushed, action.target).replace(/^./, (c) => c.toUpperCase())}.`;
  const result = `Lime approved ("${answer}"); harness ${verb} from ${action.branch}.${pushNote}${broken}`;
  const p = plan({ status: 'done', result: review ? `${result}\n${review}` : result, notesAppend: result });
  const closed = !!p && this.patchTask(task.id, { ...p, approveAction: undefined });
  this.flushDeferredAsks();
  if (!closed) {
    this.appendLog({ kind: 'approved-merge-exception', id: task.id, branch: action.branch, target: action.target, reason: 'merged, but the ledger refused to close the card' });
    this.mailBossAnswer(task, q, answer, `The harness ${verb} on Lime's approve, but the ledger refused to close the card; close it yourself.`, false, true);
    return { assignee: null, boss: true };
  }
  this.appendLog({ kind: 'approved-merge', id: task.id, branch: action.branch, target: action.target, head: attempt.head, mode: attempt.kind === 'merged' && picked ? 'cherry-pick' : attempt.kind });
  const cleanup = this.postMergeCloseout({
    repo: action.repo, worktree: action.worktree, branch: action.branch, target: action.target,
    head: attempt.kind === 'merged' ? attempt.head : attempt.tip,
    ...(attempt.kind === 'merged' ? { before: attempt.before } : {}), workerId: assignee, picked
  }, 'approved-merge-cleanup', task.id);
  if (mergedWorkerMailNeeded(cleanup, attempt.worktreeProblem)) this.send({ to: assignee, act: 'inform', subject: `MERGED ${task.id}: ${action.branch} into ${action.target} (${sha})`, body: mergedWorkerBody(task, action, answer, attempt.head, cleanup, attempt.worktreeProblem, picked ? 'cherry-pick' : 'fast-forward', pushed) }, 'harness');
  if (picked) {
    // The harness landed commits the worker did not rebase: the Boss hears it; the worker only learns it merged.
    this.mailBossAnswer(task, q, answer, `The harness ${verb} from ${action.branch}.${pushNote}`);
    return { assignee, boss: true };
  }
  // Lime's approve led the answer and a note followed it: the merge stood on the approve word, so the Boss gets the note.
  const note = approveLeadNote(answer);
  if (note) {
    this.mailBossAnswer(task, q, answer, `Lime approved "${answer.trim().split(/\s+/)[0]}" and added a note, which the merge did not wait on: "${note}". The harness ${verb} from ${action.branch}.${pushNote}`);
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
  if (this.ffMergeDeps?.repos) return { ...this.ffMergeDeps };
  const live = mergeProjects(this.root());
  return { ...this.ffMergeDeps, repos: live.repos, bases: { ...live.bases, ...this.ffMergeDeps?.bases } };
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
    sender, msg, tasks, repos: deps.repos ?? {}, ...(deps.bases ? { bases: deps.bases } : {}),
    ...(local ? { localOnlyAgents: typeof local === 'function' ? local() : local } : {}),
    roster: Object.entries(this.registry().agents).map(([id, a]) => ({ id, name: a.name })),
    closing, ...(evidence ? { campSuite: evidence } : {}), dryRun, ...(expectedHead ? { expectedHead } : {}),
    wakeCardIds: this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg))
  };
}



/** The child's ASK ME and log calls from landAndPush, filed here in the order it made them. */
export function replayLand(this: HiveManager, calls: FfMergeEval['land']): void {
  const land = this.ffDeps().land;
  for (const c of calls) {
    try { if (c.kind === 'ask') land?.ask(c.question, c.cardId); else land?.log(c.entry); } catch (e) { console.error('[merge eval] land replay', e); }
  }
}



/** handleHarnessFfMerge for an async caller: in the child, in place when the child cannot run it. */
export async function ffMergeOffMain(this: HiveManager, sender: string, msg: HiveMessage, tasks: readonly unknown[], closing: boolean, evidence: CampSuiteEvidence | undefined, dryRun: boolean, expectedHead?: string): Promise<HarnessFfMergeOutcome | null> {
  const inPlace = (): HarnessFfMergeOutcome | null => {
    const roster = Object.entries(this.registry().agents).map(([id, a]) => ({ id, name: a.name }));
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
export async function prepareSuiteOffMain(this: HiveManager, plan: QueuedCampSuite, workerIdle?: () => boolean, prior?: CampSuiteEvidence): Promise<ReturnType<typeof prepareQueuedCampSuite>> {
  if (this.ffEvalInPlace()) return prepareQueuedCampSuite(plan, this.ffMergeDeps?.git, workerIdle, prior);
  try {
    return await this.mergeEval.prepareSuite({ plan, ...(workerIdle ? { workerIdle: workerIdle() } : {}), ...(prior ? { prior } : {}) });
  } catch (e) {
    this.appendLog({ kind: 'merge-eval-child-failed', branch: plan.branch, reason: e instanceof Error ? e.message.split('\n')[0] : String(e) });
    return prepareQueuedCampSuite(plan, this.ffMergeDeps?.git, workerIdle, prior);
  }
}



/** The router's gate for a done bound for autoFfMergeOnDone: 'pending' while its evaluation runs in the child (the
 *  done stays in the outbox, as a done's typecheck does), 'ready' once it settled (the next autoFfMergeOnDone takes
 *  it), 'inline' when autoFfMergeOnDone evaluates in place (a fake git, no child, or not a worker's done). */
export function ffMergeGate(this: HiveManager, full: string, msg: HiveMessage, evidence: CampSuiteEvidence | undefined): 'pending' | 'ready' | 'inline' {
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
  entry.done = this.mergeEval.ffMerge(this.ffMergeInput(msg.from, msg, this.ledgerBatch?.tasks ?? [], false, evidence, !!this.mergeReviewer))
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
  const ask = engineLedgerAsk(text, nowMs, { ...input, openAskExists });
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
export function landDeps(this: HiveManager): LandDeps {
  const mailBoss = (question: string, cardId: string | undefined, land: LandScope | undefined): void => {
    const key = `${cardId ?? ''}\n${question.split('\n', 1)[0]}`;
    if (this.pushFailMailed.has(key)) return;
    this.pushFailMailed.set(key, land ? landScopeKey(land) : '');
    this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: 'Push failed after a merge', body: question }, 'harness');
  };
  return {
    log: (e) => {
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
      const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: cardId, humanQAAppend: { q, answers: ['Pushed', 'Leave local'] } } });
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
