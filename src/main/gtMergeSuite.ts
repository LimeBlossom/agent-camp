import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { suiteRegressions, type CampSuitePlan, type CampSuiteResult, type SuiteFailure, type SuiteRun } from './campMergeSuite';
import { cleanGitEnv } from './suiteNode';
import { inAgentScope } from './agentScope';
import { execInGroup } from './jobDeadline';

// Card 3987: Camp gates a WWR (GT) merge itself. On the candidate and on the base head it runs the Core fast suite,
// reads the Unity compile errors and runs EditMode, then declines only the failures the base does not already have.
// A candidate that changes nothing under GT_UNITY_INPUTS runs the Core lane only.

/** The Core lane runs the fast suite: Slow diagnostics can run for over an hour and never gate a merge. */
export const GT_CORE_FILTER = 'Category!=Slow';
export const GT_CORE_PROJECT = 'Core.Tests/Core.Tests.csproj';

export type GtLane = 'Core' | 'EditMode' | 'Compile';

/** Which lanes a snapshot runs: 'core' skips Unity (compile and EditMode), 'all' runs all three. */
export type GtLanes = 'core' | 'all';

/** The folders Unity reads. Unity loads Core as the committed Assets/Plugins DLL, never from Core source. */
export const GT_UNITY_INPUTS = ['Assets/', 'Packages/', 'ProjectSettings/'];

export function touchesUnity(paths: readonly string[]): boolean {
  return paths.some((p) => GT_UNITY_INPUTS.some((dir) => p.startsWith(dir)));
}

/** One committed snapshot of the WWR tree, gated. editMode is null when the snapshot ran the Core lane only. */
export interface GtSnapshotRun {
  compileErrors: string[];
  core: SuiteRun;
  editMode: SuiteRun | null;
}

/** The tests the target itself fails, as the gate's baseline run found them. */
export interface GtRedBaseline { repo: string; base: string; lanes: GtLanes; failing: string[] }

export interface GtSuiteOptions {
  /** Told of a red baseline; a throw from it never changes the gate result. */
  onRedBaseline?: (red: GtRedBaseline) => void;
  /** Runs the three lanes on one committed snapshot; tests fake it. */
  runSnapshot?: (repo: string, head: string, signal?: AbortSignal, lanes?: GtLanes) => Promise<GtSnapshotRun>;
  /** The paths that differ between base and candidate; tests fake it. Null when git could not say. */
  changedPaths?: (repo: string, base: string, candidate: string) => string[] | null;
  /** Aborts both runs (the gate job timed out). */
  signal?: AbortSignal;
}

const failure = (lane: GtLane, name: string, message?: string): SuiteFailure => ({
  key: JSON.stringify([lane, name]),
  label: `${lane}: ${name}`,
  comparable: true,
  mustPass: false,
  ...(message ? { message } : {})
});

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function xmlText(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => XML_ENTITIES[e]);
}
function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? xmlText(m[1]) : undefined;
}
const MESSAGE_MAX = 600;

/** A Unity Test Framework results.xml (NUnit 3) as the EditMode lane. Throws when the file has no test-run totals. */
export function parseNUnitResults(xml: string): SuiteRun {
  const run = /<test-run\b[^>]*>/.exec(xml);
  const total = run ? attr(run[0], 'total') : undefined;
  const failedCount = run ? attr(run[0], 'failed') : undefined;
  if (!run || total === undefined || failedCount === undefined) throw new Error('EditMode results have no <test-run> totals');
  const tests = Number(total);
  if (!Number.isSafeInteger(tests) || tests <= 0) throw new Error('EditMode ran no tests');
  const failures: SuiteFailure[] = [];
  for (const m of xml.matchAll(/<test-case\b([^>]*?)(\/>|>([\s\S]*?)<\/test-case>)/g)) {
    if (attr(m[1], 'result') !== 'Failed') continue;
    const name = attr(m[1], 'fullname') ?? attr(m[1], 'name') ?? '?';
    const message = m[3] ? /<message>([\s\S]*?)<\/message>/.exec(m[3])?.[1] : undefined;
    failures.push(failure('EditMode', name, message ? xmlText(message).trim().slice(0, MESSAGE_MAX) : undefined));
  }
  return { tests, failed: Number(failedCount), failures };
}

/** A dotnet test TRX as the Core lane. Throws when the file has no counters. */
export function parseTrxResults(xml: string): SuiteRun {
  // A killed test host still leaves a TRX whose totals cover only the tests that had finished.
  if (/<RunInfo\b[^>]*outcome="Error"[^>]*>\s*<Text>The active test run was aborted/.test(xml)) throw new Error('the Core run was aborted before it finished (its test host was killed or crashed)');
  const counters = /<Counters\b[^>]*>/.exec(xml);
  const total = counters ? attr(counters[0], 'total') : undefined;
  const failedCount = counters ? attr(counters[0], 'failed') : undefined;
  if (!counters || total === undefined || failedCount === undefined) throw new Error('Core TRX has no <Counters> totals');
  const tests = Number(total);
  if (!Number.isSafeInteger(tests) || tests <= 0) throw new Error('Core ran no tests');
  const failures: SuiteFailure[] = [];
  for (const m of xml.matchAll(/<UnitTestResult\b([^>]*?)(\/>|>([\s\S]*?)<\/UnitTestResult>)/g)) {
    if (attr(m[1], 'outcome') !== 'Failed') continue;
    const message = m[3] ? /<Message>([\s\S]*?)<\/Message>/.exec(m[3])?.[1] : undefined;
    failures.push(failure('Core', attr(m[1], 'testName') ?? '?', message ? xmlText(message).trim().slice(0, MESSAGE_MAX) : undefined));
  }
  return { tests, failed: Number(failedCount), failures };
}

/** C# compiler errors in a Unity log, each line verbatim and once. */
export function unityCompileErrors(log: string): string[] {
  const seen = new Set<string>();
  for (const line of log.split('\n')) {
    const trimmed = line.trim();
    if (/: error CS\d+:/.test(trimmed)) seen.add(trimmed);
  }
  return [...seen];
}

function snapshotFailures(run: GtSnapshotRun): SuiteFailure[] {
  return [...run.compileErrors.map((e) => failure('Compile', e)), ...run.core.failures, ...(run.editMode?.failures ?? [])];
}

function laneSummary(run: GtSnapshotRun): string {
  const compile = run.compileErrors.length ? `, ${run.compileErrors.length} compile errors` : '';
  const core = `WWR gate: Core (${GT_CORE_FILTER}) ${run.core.tests} tests, ${run.core.failed} failed`;
  if (!run.editMode) return `${core}; Unity compile and EditMode skipped (no Unity files changed)`;
  return `${core}; EditMode ${run.editMode.tests} tests, ${run.editMode.failed} failed${compile}`;
}

const BASELINE_CACHE_SIZE = 8;
const baselineRuns = new Map<string, Promise<GtSnapshotRun>>();

/** A base head's gate result depends on that sha alone, so candidates against one base share one run. A failed run is
 *  dropped so the next candidate retries it. */
function baselineRun(repo: string, base: string, lanes: GtLanes, run: () => Promise<GtSnapshotRun>): Promise<GtSnapshotRun> {
  const key = `${repo}\0${base}\0${lanes}`;
  // A full base run also answers a Core-only candidate.
  const cached = baselineRuns.get(key) ?? (lanes === 'core' ? baselineRuns.get(`${repo}\0${base}\0all`) : undefined);
  if (cached) return cached;
  const fresh = run();
  baselineRuns.set(key, fresh);
  fresh.catch(() => { if (baselineRuns.get(key) === fresh) baselineRuns.delete(key); });
  while (baselineRuns.size > BASELINE_CACHE_SIZE) baselineRuns.delete(baselineRuns.keys().next().value as string);
  return fresh;
}

export function clearGtBaselineRuns(): void {
  baselineRuns.clear();
}

const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0];

function gitChangedPaths(repo: string, base: string, candidate: string): string[] | null {
  try {
    return execFileSync('git', ['-C', repo, 'diff', '--name-only', '--no-renames', base, candidate], { env: cleanGitEnv(), encoding: 'utf8', maxBuffer: OUTPUT_MAX_BUFFER }).split('\n').filter(Boolean);
  } catch {
    return null;
  }
}

/** A candidate that changes nothing Unity reads runs the Core lane only, on itself and on its base. */
export function gtLanesFor(plan: CampSuitePlan, changedPaths: GtSuiteOptions['changedPaths'] = gitChangedPaths): GtLanes {
  const paths = changedPaths(plan.repo, plan.base, plan.candidate);
  return paths && !touchesUnity(paths) ? 'core' : 'all';
}

/** Gate one WWR candidate against its base head. Only a red candidate waits for the base run. */
export async function runGtMergeSuite(plan: CampSuitePlan, options?: GtSuiteOptions): Promise<CampSuiteResult> {
  const snapshot = options?.runSnapshot ?? defaultGtSnapshotRunner();
  let revision = plan.candidate;
  try {
    const lanes = gtLanesFor(plan, options?.changedPaths);
    const candidate = await snapshot(plan.repo, plan.candidate, options?.signal, lanes);
    const failures = snapshotFailures(candidate);
    if (failures.length === 0) return { ok: true, line: laneSummary(candidate) };
    revision = plan.base;
    const base = await baselineRun(plan.repo, plan.base, lanes, () => snapshot(plan.repo, plan.base, options?.signal, lanes));
    const onTarget = snapshotFailures(base);
    if (onTarget.length) {
      try { options?.onRedBaseline?.({ repo: plan.repo, base: plan.base, lanes, failing: onTarget.map((f) => f.label) }); } catch { /* the verdict stands */ }
    }
    const regressions = suiteRegressions(failures, onTarget);
    if (regressions.length === 0) {
      revision = plan.candidate;
      if (candidate.editMode?.tests === 0) throw new Error('EditMode ran no tests because Unity compilation failed');
      return { ok: true, line: `${laneSummary(candidate)} ${GT_RED_BASELINE_NOTE}` };
    }
    return {
      ok: false,
      reason: `WWR gate (${lanes === 'core' ? 'Core fast only, no Unity files changed' : 'Core fast, compile, EditMode'}) found regressions against ${plan.base.slice(0, 8)}:\n${regressions.map(({ label }) => `- ${label}`).join('\n')}`,
      failing: regressions.map(({ label }) => label),
      messages: regressions.flatMap(({ label, message }) => (message ? [{ label, message }] : []))
    };
  } catch (error) {
    return { ok: false, reason: `WWR gate could not verify ${revision.slice(0, 8)}: ${firstLine(error)}`, failing: [], ...(revision === plan.base && plan.base !== plan.candidate ? { onTarget: true as const } : {}) };
  }
}

export interface GtBatchOutcome<T> {
  accepted: T[];
  declined: Array<{ item: T; result: CampSuiteResult }>;
  /** Items the run budget ran out before judging; each one's own job decides it. */
  unjudged: T[];
}

/** Several queued GT dones run one gate on the combined candidate (queue order). Only a red gate bisects: each half is
 *  tested on top of the dones already accepted, and a single red done is declined with its gate result. */
export async function bisectGtBatch<T>(items: readonly T[], gate: (items: T[]) => Promise<CampSuiteResult>, budgetLeft: () => boolean = () => true, landAt = Infinity): Promise<GtBatchOutcome<T>> {
  const accepted: T[] = [];
  const declined: GtBatchOutcome<T>['declined'] = [];
  const unjudged: T[] = [];
  const settle = async (group: T[]): Promise<void> => {
    if (group.length === 0) return;
    if (!budgetLeft() || accepted.length >= landAt) { unjudged.push(...group); return; }
    const result = await gate([...accepted, ...group]);
    if (result.ok) { accepted.push(...group); return; }
    if (group.length === 1) { declined.push({ item: group[0], result }); return; }
    const mid = Math.ceil(group.length / 2);
    await settle(group.slice(0, mid));
    await settle(group.slice(mid));
  };
  if (items.length) await settle([...items]);
  return { accepted, declined, unjudged };
}

/** bisectGtBatch, narrowed: once a group is red in named test files (the first such red, so a group that did not merge first does not spend it), each split runs only those files, and
 *  one full gate (files null) on the accepted set confirms them. A confirm red in new files widens the set; a red in
 *  no new file (a failure only the whole suite shows) bisects the accepted set again on full gates. */
/** budgetLeft(reserve) says whether a run is left with reserve more still to spare: narrowed splits keep one for the confirm.
 *  startFiles: the files an earlier batch was red in, for dones it left unjudged; the first run is narrowed to them, so the known red is not paid for on a full suite again. */
export async function bisectGtBatchNarrowed<T>(items: readonly T[], gate: (items: T[], files: readonly string[] | null) => Promise<CampSuiteResult>, budgetLeft: (reserve: number) => boolean = () => true, landAt = Infinity, startFiles: readonly string[] | null = null): Promise<GtBatchOutcome<T> & { narrowed: string[] | null }> {
  const filesOf = (result: CampSuiteResult): string[] => (result.ok ? [] : [...new Set(result.files ?? [])].sort());
  const declined: GtBatchOutcome<T>['declined'] = [];
  const unjudged: T[] = [];
  let files: string[] | null = startFiles?.length ? [...startFiles].sort() : null;
  let narrowed: string[] | null = files;
  let narrowable = true;
  let pool = [...items];
  for (;;) {
    const out = await bisectGtBatch(pool, async (group) => {
      const result = await gate(group, files);
      if (narrowable && !files) {
        const named = filesOf(result);
        if (named.length) files = narrowed = named;
      }
      return result;
    }, () => budgetLeft(files ? 1 : 0), landAt);
    declined.push(...out.declined);
    unjudged.push(...out.unjudged);
    if (!files || !out.accepted.length) return { accepted: out.accepted, declined, unjudged, narrowed };
    if (!budgetLeft(0)) return { accepted: [], declined, unjudged: [...unjudged, ...out.accepted], narrowed };
    const confirm = await gate(out.accepted, null);
    if (confirm.ok) return { accepted: out.accepted, declined, unjudged, narrowed };
    const known: readonly string[] = files;
    const extra = filesOf(confirm).filter((file) => !known.includes(file));
    files = extra.length ? [...known, ...extra].sort() : null;
    if (!files) narrowable = false;
    pool = out.accepted;
  }
}

export type GitCmd = (cwd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
/** Ends the line of a green whose failures the target has too: such a green answers for that target only. */
export const GT_RED_BASELINE_NOTE = '(also failing on target)';
const BATCH_COMMIT_IDENTITY = ['-c', 'user.name=Camp', '-c', 'user.email=camp@localhost'];

/** The tree of a commit; the gate's verdict depends on it alone. */
export function gtTreeOf(repo: string, commit: string, gitCmd: GitCmd): string | null {
  const res = gitCmd(repo, ['rev-parse', '--verify', '--quiet', `${commit}^{tree}`]);
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null;
}

/** The combined candidate of a batch: `tips` merged onto `base` in order, as an unreferenced commit (no ref or
 *  checkout moves). A tip the chain fast-forwards to is used as it is. Null when a tip does not merge cleanly. */
export function chainGtCandidate(repo: string, base: string, tips: readonly string[], gitCmd: GitCmd): { commit: string; tree: string } | null {
  let head = base;
  for (const tip of tips) {
    if (gitCmd(repo, ['merge-base', '--is-ancestor', head, tip]).status === 0) { head = tip; continue; }
    const merged = gitCmd(repo, ['merge-tree', '--write-tree', head, tip]);
    const tree = merged.stdout.split('\n')[0].trim();
    if (merged.status !== 0 || !tree) return null;
    const commit = gitCmd(repo, [...BATCH_COMMIT_IDENTITY, 'commit-tree', tree, '-p', head, '-p', tip, '-m', 'Batch gate candidate']);
    if (commit.status !== 0 || !commit.stdout.trim()) return null;
    head = commit.stdout.trim();
  }
  const tree = gtTreeOf(repo, head, gitCmd);
  return tree ? { commit: head, tree } : null;
}

export interface GtSnapshotDeps {
  /** Runs EditMode on a project folder through the Unity broker (its slot limit, never -nographics) and writes the
   *  NUnit results to resultsXml. Resolves the Unity log text; rejects when the broker refused or the run failed. */
  runEditMode: (project: string, resultsXml: string, signal?: AbortSignal) => Promise<{ log: string }>;
  /** Folder for scratch trees (default the OS temp dir). */
  scratchRoot?: string;
  /** Bound on the Core lane. */
  coreTimeoutMs?: number;
}

const exec = promisify(execFile);
const CORE_TIMEOUT_MS = 20 * 60_000;
const OUTPUT_MAX_BUFFER = 64 * 1024 * 1024;

let editModeRunner: GtSnapshotDeps['runEditMode'] | null = null;
let snapshotScratchRoot: string | undefined;
/** index.ts wires the Unity broker in; until then the EditMode lane cannot run and the gate cannot verify. */
export function setGtEditModeRunner(run: GtSnapshotDeps['runEditMode'] | null, scratchRoot?: string): void {
  editModeRunner = run;
  snapshotScratchRoot = scratchRoot;
}

/** The broker's bound on the EditMode run itself, once it has started. */
export const GT_EDITMODE_TIMEOUT_SEC = 3600;
const BROKER_POLL_MS = 5_000;
/** How long a request may sit unclaimed (the broker's slots or the project held) before the lane gives up. */
const BROKER_CLAIM_WAIT_MS = 45 * 60_000;
/** How long after the broker's own timeout a claimed run may still owe its result. */
const BROKER_RESULT_GRACE_MS = 5 * 60_000;
/** How long an abandoned, claimed run gets to die and report before the lane stops waiting for it. */
const BROKER_CANCEL_SETTLE_MS = 2 * 60_000;

/** The broker's system queue (<hive>/unity-preflight/requests) as the EditMode lane sees it. */
export interface BrokerQueue {
  submit(reqId: string, request: object): Promise<void>;
  /** True while the request still sits in the queue, unclaimed. */
  waiting(reqId: string): boolean;
  /** Removes an unclaimed request; false when the broker already holds it. */
  withdraw(reqId: string): Promise<boolean>;
  reported(reqId: string): boolean;
  /** The finished run: the broker's reason, its log ('' when none), and whether results XML was copied to resultsXml. */
  collect(reqId: string, resultsXml: string): Promise<{ reason: string | null; log: string; xml: boolean }>;
}

export interface LaneClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realClock: LaneClock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** The queue on disk. A request lands under a name the broker skips and is renamed into place, so the broker never
 *  reads a half-written one. */
export function fileBrokerQueue(hiveRoot: string): BrokerQueue {
  const requests = join(hiveRoot, 'unity-preflight', 'requests');
  const request = (reqId: string): string => join(requests, `${reqId}.json`);
  const resultsDir = (reqId: string): string => join(hiveRoot, 'unity-preflight', 'results', reqId);
  return {
    async submit(reqId, body) {
      await mkdir(requests, { recursive: true });
      const partial = `${request(reqId)}.partial`;
      await writeFile(partial, JSON.stringify(body, null, 2) + '\n');
      await rename(partial, request(reqId));
    },
    waiting: (reqId) => existsSync(request(reqId)),
    withdraw: (reqId) => unlink(request(reqId)).then(() => true, () => false),
    reported: (reqId) => existsSync(join(resultsDir(reqId), 'result.json')),
    async collect(reqId, resultsXml) {
      const dir = resultsDir(reqId);
      const result = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8')) as { reason?: string | null; logPath?: string | null };
      const log = await readFile(result.logPath || join(dir, 'unity.log'), 'utf8').catch(() => '');
      const xml = (await readdir(dir).catch(() => [] as string[])).includes(EDITMODE_RESULTS_NAME);
      if (xml) await copyFile(join(dir, EDITMODE_RESULTS_NAME), resultsXml);
      return { reason: result.reason ?? null, log, xml };
    }
  };
}

export interface BrokerEditModeOptions {
  pollMs?: number;
  claimWaitMs?: number;
  /** Wait for a result after the claim; default the run's own timeout plus a grace. */
  resultWaitMs?: number;
  cancelSettleMs?: number;
  /** Stops the claimed run in the broker (UnityBroker.cancelPreflight); false while no Unity of it runs. */
  cancel?: (reqId: string) => boolean;
  clock?: LaneClock;
}
const EDITMODE_RESULTS_NAME = 'editmode-results.xml';

/** The EditMode lane through the Unity broker's system queue, which holds the run cap, the project lock and the memory
 *  gate like any agent run, and refuses -nographics. A red run still resolves: the results and the log are what the
 *  gate compares; only a run that left neither rejects. queue() is null while the hive is disabled. */
export function brokerEditModeRunner(queue: () => BrokerQueue | null, options: BrokerEditModeOptions = {}): GtSnapshotDeps['runEditMode'] {
  const pollMs = options.pollMs ?? BROKER_POLL_MS;
  const claimWaitMs = options.claimWaitMs ?? BROKER_CLAIM_WAIT_MS;
  const resultWaitMs = options.resultWaitMs ?? GT_EDITMODE_TIMEOUT_SEC * 1000 + BROKER_RESULT_GRACE_MS;
  const cancelSettleMs = options.cancelSettleMs ?? BROKER_CANCEL_SETTLE_MS;
  const clock = options.clock ?? realClock;
  const minutes = (ms: number): number => Math.max(1, Math.round(ms / 60_000));
  return async (project, resultsXml, signal) => {
    const q = queue();
    if (!q) throw new Error('the hive is disabled, so the Unity broker cannot run EditMode');
    const reqId = `gt-gate-${clock.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await q.submit(reqId, { project, args: ['-runTests', '-testPlatform', 'EditMode', '-testResults', EDITMODE_RESULTS_NAME], timeoutSec: GT_EDITMODE_TIMEOUT_SEC });
    // A capped quit drain aborts and exits at once, before the next poll could stop Unity.
    signal?.addEventListener('abort', () => options.cancel?.(reqId), { once: true });
    const queuedAt = clock.now();
    let claimedAt: number | null = null;
    let abandoned: { why: string; at: number } | null = null;
    while (!q.reported(reqId)) {
      if (claimedAt === null && !q.waiting(reqId)) claimedAt = clock.now();
      if (!abandoned) {
        const why = signal?.aborted ? 'the gate was cancelled'
          : claimedAt === null && clock.now() - queuedAt > claimWaitMs ? `the Unity broker did not start it within ${minutes(claimWaitMs)} min`
          : claimedAt !== null && clock.now() - claimedAt > resultWaitMs ? `the Unity broker reported no result within ${minutes(resultWaitMs)} min of starting it`
          : null;
        if (why) {
          // Unclaimed, the request is withdrawn and the broker never starts it. A failed withdraw means the broker holds it.
          if (claimedAt === null && await q.withdraw(reqId)) throw new Error(`EditMode run ${reqId} abandoned: ${why}`);
          abandoned = { why, at: clock.now() };
        }
      }
      if (abandoned) {
        // Claimed: Unity is (or is about to be) running in the project folder. Stop it so its slot frees now, and wait
        // for its result so the caller touches the folder only after Unity is gone.
        options.cancel?.(reqId);
        if (clock.now() - abandoned.at > cancelSettleMs) break;
      }
      await clock.sleep(pollMs);
    }
    if (abandoned) throw new Error(`EditMode run ${reqId} abandoned: ${abandoned.why}`);
    const { reason, log, xml } = await q.collect(reqId, resultsXml);
    // A killed run (stall, timeout, cancel) leaves a partial log and no results: report the broker's cause, not a log with no test lines.
    if (!xml && (!log || /^(stalled|timed out|cancelled)/.test(reason ?? ''))) throw new Error(`Unity broker EditMode run ${reqId} failed: ${reason ?? 'no log and no results'}`);
    return { log };
  };
}

function defaultGtSnapshotRunner(): (repo: string, head: string, signal?: AbortSignal, lanes?: GtLanes) => Promise<GtSnapshotRun> {
  return (repo, head, signal, lanes = 'all') => {
    if (!editModeRunner && lanes === 'all') return Promise.reject(new Error('no Unity broker is wired for the EditMode lane'));
    return runGtSnapshot(repo, head, { runEditMode: editModeRunner ?? (() => Promise.reject(new Error('no Unity broker'))), scratchRoot: snapshotScratchRoot }, signal, lanes);
  };
}

const gateTreeQueues = new Map<string, Promise<unknown>>();

/** Run the WWR gate on one committed snapshot, leaving the live checkout alone. Each repo has one persistent gate
 *  worktree under the scratch root: every snapshot checks its head out there, so Unity imports the Library once and
 *  later runs reuse it. The Library is copied from the repo only when the gate worktree is first made (a full copy
 *  when the scratch root is on another disk). Snapshots of one repo run one at a time. */
export function runGtSnapshot(repo: string, head: string, deps: GtSnapshotDeps, signal?: AbortSignal, lanes: GtLanes = 'all'): Promise<GtSnapshotRun> {
  const gateRoot = join(deps.scratchRoot ?? tmpdir(), 'md-gt-gate', createHash('sha1').update(repo).digest('hex').slice(0, 12));
  const run = (gateTreeQueues.get(gateRoot) ?? Promise.resolve()).catch(() => undefined).then(() => gtSnapshotInTree(repo, head, gateRoot, deps, signal, lanes));
  gateTreeQueues.set(gateRoot, run);
  void run.catch(() => undefined).then(() => { if (gateTreeQueues.get(gateRoot) === run) gateTreeQueues.delete(gateRoot); });
  return run;
}

async function gtSnapshotInTree(repo: string, head: string, gateRoot: string, deps: GtSnapshotDeps, signal: AbortSignal | undefined, lanes: GtLanes): Promise<GtSnapshotRun> {
  if (signal?.aborted) throw new Error('the gate was cancelled');
  const tree = join(gateRoot, 'tree');
  const git = (cwd: string, args: string[]): Promise<unknown> => exec('git', ['-C', cwd, ...args], { env: cleanGitEnv(), signal, maxBuffer: OUTPUT_MAX_BUFFER });
  await mkdir(gateRoot, { recursive: true });
  if (existsSync(join(tree, '.git'))) {
    await git(tree, ['checkout', '--force', '--detach', head]);
    // Files an earlier head's run left untracked; ignored folders (Library) stay.
    await git(tree, ['clean', '-fd']);
  } else {
    await rm(tree, { recursive: true, force: true });
    await git(repo, ['worktree', 'prune']);
    await git(repo, ['worktree', 'add', '--detach', tree, head]);
    if (existsSync(join(repo, 'Library'))) await exec('cp', ['-a', '--reflink=auto', join(repo, 'Library'), join(tree, 'Library')], { signal });
  }
  const scratch = await mkdtemp(join(gateRoot, 'run-'));
  try {
    const trx = join(scratch, 'core.trx');
    const dotnet = inAgentScope('dotnet', ['test', join(tree, GT_CORE_PROJECT), '--filter', GT_CORE_FILTER, '-v', 'q', '--logger', `trx;LogFileName=${trx}`]);
    const coreRun = execInGroup(dotnet.file, dotnet.args, { cwd: tree, signal, timeoutMs: deps.coreTimeoutMs ?? CORE_TIMEOUT_MS, maxBuffer: OUTPUT_MAX_BUFFER })
      .catch((error: { code?: unknown }) => { if (typeof error?.code !== 'number') throw error; });
    const resultsXml = join(scratch, 'editmode-results.xml');
    if (lanes === 'core') {
      await coreRun;
      return { compileErrors: [], core: parseTrxResults(await readFile(trx, 'utf8')), editMode: null };
    }
    const editRun = deps.runEditMode(tree, resultsXml, signal);
    // Both lanes settle before the tree is released to the next snapshot, also when one of them failed.
    const [coreDone, editDone] = await Promise.allSettled([coreRun, editRun]);
    if (coreDone.status === 'rejected') throw coreDone.reason;
    if (editDone.status === 'rejected') throw editDone.reason;
    const core = parseTrxResults(await readFile(trx, 'utf8'));
    const compileErrors = unityCompileErrors(editDone.value.log);
    const editMode = compileErrors.length && !existsSync(resultsXml) ? { tests: 0, failed: 0, failures: [] } : parseNUnitResults(await readFile(resultsXml, 'utf8'));
    return { compileErrors, core, editMode };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
