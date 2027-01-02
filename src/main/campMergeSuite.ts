import { execFile } from './childProcess';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, readdir, rmdir } from 'node:fs/promises';
import { campTempDirAsync } from './campTempDir';
import { removeTree } from './removeTree';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { inGateScope } from './agentScope';
import { DEFAULT_TEST_TIMEOUT_SEC } from './mergePreflight';
import { CAMP_SUITE_JOB_BOUND_MS } from './hiveTypes';
import { cleanGitEnv, suiteNodeAsync } from './suiteNode';
import { suiteIncompleteReason } from './suiteCompletion';
import { acquireSuiteLock, SUITE_LOCK_OFF } from './suiteLock';
import { DEFAULT_DONE_PRECHECK_STATIC_TESTS, errorEntries, unmatchedEntries } from './donePrecheckStatic';
import { leakLabel, leaksBeyond, leaksDetail, openSuiteTmp, realLeakNote, suiteLeaks, type SuiteLeak, type SuiteTmp } from './suiteTmp';
import { linkWorktreeDeps } from './worktreeDeps';
import { removeWorktreeGuarded } from './worktreeGuard';
import type { GateResolution } from './gateResolution';
import type { TargetHeld } from './targetUpstream';
import type { ProjectSuite } from './projects';

export interface CampSuitePlan {
  repo: string;
  candidate: string;
  base: string;
  /** Set when `candidate` is a scratch rebase of this worker tip that left the worker's checked-out ref alone: the merge lands `candidate` only while the fetched tip is still this one. */
  rebasedFrom?: string;
  /** Set when `candidate` is a gate rebase of this worker tip and the branch now names `candidate`: the card records the move. */
  movedFrom?: string;
  /** Set when `candidate` resolved a real conflict at the gate (gateConflict.ts): the record the card keeps. */
  resolution?: GateResolution;
}

/** A verdict: a green line, or a decline with its prose reason for the mail and the typed names of the failing tests
 *  (empty when the suite could not verify at all). The card records the names, never a parse of the reason. */
/** A temp folder the candidate caused is the candidate's to fix, so it is a named red like a failing test. */
export const suiteLeakLabel = (leak: SuiteLeak): string => `suite temp leak: ${leakLabel(leak)}`;
/** What the gate learned about one red file, for the log rows. target and confirm are set only for a file still timing out after the rerun. */
export interface SuiteRedFile {
  file: string;
  timeout: boolean;
  rerun: 'green' | 'timeout' | 'red' | 'error' | 'untrusted' | 'not-run';
  rerunError?: string;
  target?: 'green' | 'timeout' | 'red' | 'absent' | 'untrusted';
  /** The branch's run after the target finished the file. */
  confirm?: 'green' | 'timeout' | 'red' | 'error' | 'untrusted';
}
export type CampSuiteResult = { ok: true; line: string; reds?: SuiteRedFile[] } | { ok: false; reason: string; failing: string[]; /** Card 601: the failing tests the target is red on too (not caused by the candidate), the only ones a fix card is filed for. */ redOnTarget?: string[]; messages?: SuiteRedMessage[]; /** The test files of the failing tests, for a bisect that reruns only them. */ files?: string[]; /** The target's run could not verify, not the candidate's: the hold does not charge the branch. */ onTarget?: true; /** Only whole-file timeouts are left and none is shown to be the branch's: held, never declined (card 693). */ unverified?: true; reds?: SuiteRedFile[]; /** The candidate's run hit its outer limit with these files still running. */ killed?: string[] };
/** A declined red test with the assertion message node reported, for the gate log (never mailed). */
export interface SuiteRedMessage { label: string; message: string }
export const SUITE_RED_MESSAGE_MAX = 600;
/** What both gates keep for comparing a failure with the target's: a static test lists every offender after its
 *  first line, and a cut list reads as a smaller one. */
export const SUITE_RED_COMPARE_MAX = 20_000;
/** `conflict` marks a failed rebase that stopped with unmerged paths (a real conflict), as opposed to one that could not run at all. */
export interface CampSuiteConflict { files: string[] }
export type CampSuiteEvidence = CampSuitePlan & ({ result: CampSuiteResult } | { rebaseFailure: string; conflict?: CampSuiteConflict; targetHeld?: TargetHeld });

import { execGateJob } from './gateJob';
import { deadlineError } from './jobDeadline';
import { currentGateCpuWeight } from './gtGateLane';
import type { FileTime } from './suiteRowFields';
import type { MachineLoad } from './flakeCard';
const exec = promisify(execFile);
/** node caps each whole test file at this, and each test in it. 120 s is about 4x the slowest test of a green full run (28.6 s under 16-way load, card 852), so a file of many tests can pass it on a loaded machine (card 693). */
export const SUITE_TEST_TIMEOUT_MS = 120_000;
const SUITE_COMMAND = `node --test --test-timeout=${SUITE_TEST_TIMEOUT_MS} test/*.test.cjs`;
const TEST_CONCURRENCY = 16;
const TYPE_ERRORS_NAMED = 20;
const SUITE_GLOB = 'test/*.test.cjs';
/** Left under the gate job's bound for teardown after a kill: a run ended by the bound names no file. */
export const SUITE_JOB_MARGIN_MS = 2 * 60_000;
/** The limit on one whole suite run, or null when the remaining job budget cannot cover one file limit plus teardown margin.
 *  It passes each file's own limit by the usual run time, so a file that starts within that time still reaches its own limit
 *  and node names it, while staying inside the time left in the gate job's bound. */
export const suiteRunLimitMs = (fileLimitMs: number, remainingJobMs = CAMP_SUITE_JOB_BOUND_MS): number | null => {
  const budgetMs = remainingJobMs - SUITE_JOB_MARGIN_MS;
  if (budgetMs <= fileLimitMs) return null;
  return Math.min(fileLimitMs + DEFAULT_TEST_TIMEOUT_SEC * 1000, budgetMs);
};
// Use Node's test events so a log line printed by a test cannot be mistaken for a verdict.
export const REPORTER = `data:text/javascript,${encodeURIComponent(`
import * as os from 'node:os';
export default async function* (events) {
  for await (const { type, data } of events) {
    if (type === 'test:summary') {
      // node sends one per test file that ran to its end, then one for the whole run (no file).
      yield JSON.stringify(data.file ? { type: 'file-summary', file: data.file, tests: data.counts.tests } : { type, counts: data.counts }) + '\\n';
    } else if (type === 'test:enqueue' && data.nesting === 0 && data.file?.endsWith(data.name)) {
      yield JSON.stringify({ type: 'test-file', file: data.file }) + '\\n';
    } else if (type === 'test:dequeue' && data.nesting === 0 && data.file?.endsWith(data.name)) {
      // Enqueued files may still wait for a slot: a dequeued one is running.
      yield JSON.stringify({ type: 'file-begin', file: data.file }) + '\\n';
    } else if (type === 'test:pass') {
      const { name, nesting, file, skip, todo, details } = data;
      yield JSON.stringify({ type, name, nesting, file, skip, todo, suite: details?.type === 'suite' }) + '\\n';
    } else if (type === 'test:complete' && data.nesting === 0 && data.file?.endsWith(data.name)) {
      // Read here, as the file ends: by the time the gate reports a flake the overload may be over.
      const load = data.details?.error?.failureType === 'testTimeoutFailure' ? { load1: os.loadavg()[0], cpus: os.cpus().length } : undefined;
      yield JSON.stringify({ type: 'file-time', file: data.file, ms: data.details?.duration_ms, load }) + '\\n';
    } else if (type === 'test:start' || type === 'test:fail') {
      const { name, nesting, file, todo } = data;
      const { failureType, exitCode, signal, message: errorMessage, cause } = data.details?.error ?? {};
      const message = String(cause?.message ?? errorMessage ?? '').slice(0, ${SUITE_RED_COMPARE_MAX});
      // Set by test-support/mcp-session.cjs: the machine's load when a session used up its file's time.
      yield JSON.stringify({ type, name, nesting, file, failureType, exitCode, signal, todo, message, suite: data.details?.type === 'suite', deadlineLoad: cause?.fileDeadline }) + '\\n';
    }
  }
}
`)}`;

export interface SuiteFailure { /** No test file can be tied to it: nothing can rerun it. */ unowned?: boolean; key: string; label: string; comparable: boolean; mustPass: boolean; message?: string; /** The failure is the whole test file (it exited, or its file-level test timed out), not one assertion. */ fileLevel?: boolean; /** The file ran out of its time limit, as a whole or in a session that waits up to it: it is no assertion verdict. */ timeout?: boolean; /** The machine's load when the time ran out. */ load?: MachineLoad }

export interface SuiteRun {
  tests: number;
  failed: number;
  failures: SuiteFailure[];
  fileTimes?: FileTime[];
  /** The keys of the tests seen passing (a skip or todo is not a pass). */
  passed?: string[];
  /** Temp folders the run left behind, for the caller to judge (blamedLeaks). */
  leaks?: SuiteLeak[];
  /** Requested test files this commit does not have. */
  absent?: string[];
  /** The type check's error lines; set, the tests were not run. */
  typeErrors?: string[];
}

/** Test files that must pass on every merge: a red base never excuses them, because the Boss's MCP server
 *  would not start (card camp-mcp-server-electron-crash-r2: the same 8 load failures passed the gate as "also failing on target"). */
export const MUST_PASS_TEST_FILES: ReadonlySet<string> = new Set([
  'test/camp-mcp-server-load.test.cjs',
  'test/camp-mcp-graph-no-electron.test.cjs'
]);

interface SuiteEvent { type: string; name: string; nesting: number; file?: string; suite?: boolean; tests?: number }

/** The test file node ran each result in. node's `file` on a result is the file that called test(), which for a helper is not
 *  a test file. Each file's results come as one block that its summary closes; a file that died after a failure sends none, so a
 *  summary owns the block only when its test count matches. A result with no owner is absent from the map. */
function resultOwners(cwd: string, events: readonly SuiteEvent[]): Map<SuiteEvent, string> {
  const path = (file: string | undefined): string => resolve(cwd, file || '.');
  const testFiles = new Set(events.filter((event) => event.type === 'test-file').map((event) => path(event.file)));
  const owners = new Map<SuiteEvent, string>();
  let block: SuiteEvent[] = [];
  const close = (owner?: string): void => {
    for (const event of block) {
      const own = owner ?? (testFiles.has(path(event.file)) ? path(event.file) : undefined);
      if (own) owners.set(event, relative(cwd, own));
    }
    block = [];
  };
  for (const event of events) {
    if (event.type === 'file-summary') {
      close(block.filter((result) => !result.suite).length === event.tests ? path(event.file) : undefined);
    } else if (event.type === 'test:pass' || event.type === 'test:fail') {
      // The file's own result (it ran no test, exited or timed out) ends the block without counting in it.
      if (testFiles.has(path(event.file)) && path(event.name) === path(event.file)) {
        close();
        owners.set(event, relative(cwd, path(event.file)));
      } else block.push(event);
    }
  }
  close();
  return owners;
}

export function parseRun(cwd: string, stdout: string, status: number): SuiteRun {
  const passed: string[] = [];
  const events = stdout.trim().split('\n').map((line) => JSON.parse(line));
  const owners = resultOwners(cwd, events);
  const failures: SuiteFailure[] = [];
  const ancestry: string[] = [];
  const fileTimes: FileTime[] = [];
  const loads = new Map<string, MachineLoad>();
  let summary: { tests: number; failed: number } | undefined;
  for (const event of events) {
    if (event.type === 'test:summary') {
      summary = event.counts;
    } else if (event.type === 'file-time') {
      fileTimes.push([relative(cwd, resolve(cwd, event.file)), event.ms]);
      if (event.load) loads.set(relative(cwd, resolve(cwd, event.file)), event.load);
    } else if (event.type === 'test:start') {
      ancestry.length = event.nesting;
      ancestry.push(event.name);
    } else if (event.type === 'test:pass') {
      const file = owners.get(event);
      if (file && !event.skip && !event.todo) passed.push(JSON.stringify([file, [...ancestry.slice(0, event.nesting), event.name]]));
    } else if (event.type === 'test:fail' && event.failureType !== 'subtestsFailed' && !event.todo) {
      // A todo test that fails is node's expected failure: it is not a failure of this suite.
      const owner = owners.get(event);
      const file = owner ?? relative(cwd, resolve(cwd, event.file || '.'));
      const names = [...ancestry.slice(0, event.nesting), event.name];
      const fileExited = event.exitCode !== undefined || !!event.signal;
      const label = fileExited ? `${file} (test file exited)` : `${file}: ${names.join(' > ')}${owner ? '' : ' (no test file can be tied to it, so it is never excused)'}`;
      const comparable = event.failureType === 'testCodeFailure' && !fileExited;
      const fileLevel = fileExited || (names.length === 1 && !!event.file && resolve(cwd, event.name) === resolve(cwd, event.file));
      // With no test file there is nothing to rerun or compare on the base, so it is treated as must-pass.
      const mustPass = !owner || MUST_PASS_TEST_FILES.has(file);
      // A must-pass file whose MCP server never replies is declined, not held: that hang is what the file is there to catch.
      const deadline: MachineLoad | undefined = mustPass ? undefined : event.deadlineLoad;
      const timeout = !!deadline || (fileLevel && event.failureType === 'testTimeoutFailure');
      const load: MachineLoad | undefined = deadline ?? loads.get(file);
      failures.push({ key: JSON.stringify([file, names]), label, comparable, fileLevel, ...(timeout ? { timeout: true, ...(load ? { load } : {}) } : {}), mustPass, ...(owner ? {} : { unowned: true }), ...(event.message ? { message: event.message } : {}) });
    }
  }
  const totals = summary && { tests: summary.tests, failed: summary.failed };
  const incomplete = suiteIncompleteReason({ totals, exitStatus: status, failures: failures.length });
  if (incomplete || !totals) throw new Error(`the test runner did not report a complete suite: ${incomplete ?? 'no plan line: it printed no totals'}`);
  return { tests: totals.tests, failed: totals.failed, failures, ...(passed.length ? { passed } : {}), ...(fileTimes.length ? { fileTimes } : {}) };
}

/** The `node --test` arguments of a gate run. A test or whole file over the timeout fails red (testTimeoutFailure) naming itself. */
export function suiteTestArgs(files: readonly string[] = [SUITE_GLOB], timeoutMs = SUITE_TEST_TIMEOUT_MS, concurrency = TEST_CONCURRENCY): string[] {
  return ['--test', `--test-concurrency=${concurrency}`, `--test-timeout=${timeoutMs}`, `--test-reporter=${REPORTER}`, ...files];
}

function gateEnv(suiteTmp: SuiteTmp): NodeJS.ProcessEnv {
  const env = cleanGitEnv();
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  env.TMPDIR = suiteTmp.dir;
  Object.assign(env, suiteTmp.env);
  // This run is the lock's holder: a suite one of its tests starts must not wait on it.
  env.CAMP_SUITE_LOCK = SUITE_LOCK_OFF;
  return env;
}

/** A project suite's dependencies come from its main checkout; without them the failure is the checkout's, not the branch's. */
function requireDeps(repo: string, tree: string): void {
  const file = join(tree, 'package.json');
  if (!existsSync(file) || existsSync(join(repo, 'node_modules'))) return;
  const pkg = JSON.parse(readFileSync(file, 'utf8')) as { dependencies?: object; devDependencies?: object };
  if (Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length) throw new Error(`${repo} has no node_modules: run npm ci there`);
}

/** The run was killed before it could report. `unfinished` are the test files that were running; `atLimit`, that its own limit ended it. */
class SuiteKilledError extends Error {
  constructor(reason: string | null, readonly unfinished: string[], readonly atLimit: boolean) {
    super(`the test runner did not report a complete suite: ${reason}${unfinished.length ? `; still running when it was killed: ${unfinished.join(', ')}` : ''}`);
  }
}

/** The files a killed run's partial report shows as begun and not ended. */
function unfinishedFiles(cwd: string, stdout: string): string[] {
  const running = new Set<string>();
  for (const line of stdout.split('\n')) {
    let event: { type?: string; file?: string };
    // The kill can cut the last line short.
    try { event = JSON.parse(line); } catch { continue; }
    if (!event?.file) continue;
    if (event.type === 'file-begin') running.add(relative(cwd, event.file));
    else if (event.type === 'file-time') running.delete(relative(cwd, event.file));
  }
  return [...running].sort();
}

/** The repo's own `tsc --noEmit -p <config>`: its error lines, empty when it is clean. */
async function runTypecheck(node: string, cwd: string, suiteTmp: SuiteTmp, config: string, signal?: AbortSignal): Promise<string[]> {
  const tsc = join('node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(join(cwd, tsc))) throw new Error(`${tsc} is missing: run npm ci in the project's checkout`);
  const args = [tsc, '--noEmit', '--pretty', 'false', '-p', config];
  try {
    await execGateJob(inGateScope(node, args, currentGateCpuWeight()), { cwd, env: gateEnv(suiteTmp), timeoutMs: DEFAULT_TEST_TIMEOUT_SEC * 1000, signal });
    return [];
  } catch (error) {
    const out = String((error as { stdout?: string }).stdout ?? '');
    const errors = out.split('\n').filter((line) => line.includes('error TS'));
    if (!errors.length || signal?.aborted) throw error;
    return errors;
  }
}

async function runSuite(node: string, cwd: string, suiteTmp: SuiteTmp, signal?: AbortSignal, files: readonly string[] = [SUITE_GLOB], suite?: ProjectSuite, jobDeadlineMs?: number): Promise<SuiteRun> {
  const env = gateEnv(suiteTmp);
  const timeoutMs = suite?.timeoutSec ? suite.timeoutSec * 1000 : SUITE_TEST_TIMEOUT_MS;
  const args = [...suiteTmp.nodeArgs, ...suiteTestArgs(files, timeoutMs, suite?.concurrency)];
  let stdout: string;
  let status = 0;
  let stderr: string;
  if (signal?.aborted && !deadlineError(signal.reason)) throw new Error('the suite run was aborted');
  const remainingJobMs = jobDeadlineMs === undefined ? CAMP_SUITE_JOB_BOUND_MS : jobDeadlineMs - Date.now();
  const runLimitMs = suiteRunLimitMs(timeoutMs, remainingJobMs);
  if (runLimitMs === null) {
    const leftSec = Math.max(0, Math.round(remainingJobMs / 1000));
    const needSec = Math.ceil((timeoutMs + SUITE_JOB_MARGIN_MS) / 1000);
    throw new Error(`gate job budget exhausted before starting the suite (${leftSec} s left; need > ${needSec} s for a ${Math.round(timeoutMs / 1000)} s file limit)`);
  }
  try {
    ({ stdout, stderr } = await execGateJob(inGateScope(node, args, currentGateCpuWeight()), { cwd, env, timeoutMs: runLimitMs, signal }));
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean; aborted?: boolean; signal?: string | null };
    if (failure.aborted) {
      const deadline = deadlineError(signal?.reason);
      if (deadline) throw new SuiteKilledError(deadline.message, unfinishedFiles(cwd, failure.stdout ?? ''), true);
      throw new Error('the suite run was aborted');
    }
    // exec kills the run at its timeout (killed, with no string code); a signal ends it the same way.
    const timedOut = failure.killed === true && typeof failure.code !== 'string';
    if (timedOut || (failure.signal && failure.code === undefined)) {
      const reason = suiteIncompleteReason({ exitStatus: null, signal: failure.signal, timedOut, failures: 0 });
      throw new SuiteKilledError(reason, unfinishedFiles(cwd, failure.stdout ?? ''), timedOut);
    }
    if (failure.code !== 1 || typeof failure.stdout !== 'string') throw error;
    ({ stdout, stderr = '' } = failure);
    status = 1;
  }
  try {
    return parseRun(cwd, stdout, status);
  } catch (error) {
    const tail = stderr.trim().slice(-1000);
    throw new Error(`${error instanceof Error ? error.message : String(error)}${tail ? ` (${tail})` : ''}`);
  }
}

async function readCoreBare(repo: string): Promise<string | null> {
  try {
    const { stdout } = await exec('git', ['-C', repo, 'config', '--bool', 'core.bare'], { env: cleanGitEnv() });
    return stdout.trim();
  } catch {
    return null;
  }
}

const activeSnapshots = new Map<string, string[]>();

async function restoreCoreBareIfFlipped(
  repo: string,
  revision: string,
  before: string | null,
  options?: CampSuiteOptions
): Promise<void> {
  if (before === 'true') return;
  const after = await readCoreBare(repo);
  if (after !== 'true') return;
  let restored = false;
  try {
    await exec('git', ['-C', repo, 'config', 'core.bare', 'false'], { env: cleanGitEnv() });
    restored = (await readCoreBare(repo)) === 'false';
  } catch {
    restored = false;
  }
  const status = restored ? 'restored core.bare=false' : 'FAILED to restore core.bare=false';
  // Snapshots of one repo run side by side and core.bare is repo-wide, so the flip cannot be pinned to one of them: name every run in flight.
  const suspects = [...new Set([revision, ...(activeSnapshots.get(repo) ?? [])])].map((rev) => rev.slice(0, 8)).join(', ');
  console.error(
    `[camp-merge-suite] ERROR: suite run for ${repo} @ ${suspects} flipped core.bare=true; ${status}`
  );
  options?.onCoreBareRestored?.({ repo, revision, restored });
}

const repoGitLocks = new Map<string, Promise<void>>();

/** One git step on a repo at a time: candidate and base snapshots of one repo run side by side, and git worktree add/remove and the core.bare check/restore must not interleave. */
export async function withRepoGitLock<T>(repo: string, step: () => Promise<T>): Promise<T> {
  const previous = repoGitLocks.get(repo) ?? Promise.resolve();
  const turn = previous.then(step, step);
  const tail = turn.then(() => undefined, () => undefined);
  repoGitLocks.set(repo, tail);
  try { return await turn; } finally { if (repoGitLocks.get(repo) === tail) repoGitLocks.delete(repo); }
}

/** Runs a git step that may flip core.bare, restoring it if it did. */
function guardedGitStep<T>(repo: string, head: string, options: CampSuiteOptions | undefined, step: () => Promise<T>): Promise<T> {
  return withRepoGitLock(repo, async () => {
    const before = await readCoreBare(repo);
    try { return await step(); } finally { await restoreCoreBareIfFlipped(repo, head, before, options); }
  });
}

/** Make every folder under `dir` writable again: a test that leaves a read-only folder blocks both git and rm. */
async function makeWritable(dir: string): Promise<void> {
  await chmod(dir, 0o700).catch(() => undefined);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) if (entry.isDirectory()) await makeWritable(join(dir, entry.name));
}

/** Remove the scratch folder even when the worktree remove failed and left files in it. */
async function removeScratch(scratch: string): Promise<void> {
  try { await rmdir(scratch); return; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
  }
  await makeWritable(scratch);
  await removeTree(scratch);
}

export async function runSnapshot(node: string, repo: string, head: string, options?: CampSuiteOptions, signal?: AbortSignal, files?: readonly string[], typecheck?: string): Promise<SuiteRun> {
  const suite = options?.suite;
  const scratch = await campTempDirAsync('merge-suite');
  const tree = join(scratch, 'snapshot');
  activeSnapshots.set(repo, [...(activeSnapshots.get(repo) ?? []), head]);
  const bareBefore = await readCoreBare(repo);
  let added = false;
  let leaks: SuiteLeak[] = [];
  try {
    const setupStart = Date.now();
    await guardedGitStep(repo, head, options, () => exec('git', ['-C', repo, 'worktree', 'add', '--quiet', '--detach', tree, head], { env: cleanGitEnv() }));
    added = true;
    const deps = await linkWorktreeDeps(repo, tree);
    if (!deps.ok) throw new Error(deps.error);
    options?.onSnapshotSetup?.({ repo, revision: head, setupMs: Date.now() - setupStart });
    // A base snapshot can predate a test file the candidate added: node fails the whole run on a missing file.
    const present = files?.filter((file) => existsSync(join(tree, file)));
    const absent = files?.filter((file) => !present?.includes(file)) ?? [];
    if (suite) requireDeps(repo, tree);
    if (present && present.length === 0) return { tests: 0, failed: 0, failures: [], absent };
    const lock = await acquireSuiteLock({ signal });
    options?.onSuiteLock?.({ held: lock.held, waitedMs: lock.waitedMs });
    const suiteTmp = openSuiteTmp(scratch, tree);
    let run: SuiteRun;
    try {
      const typeErrors = typecheck ? await runTypecheck(node, tree, suiteTmp, typecheck, signal) : [];
      run = typeErrors.length ? { tests: 0, failed: 0, failures: [], typeErrors }
        : await runSuite(node, tree, suiteTmp, signal, present ?? suite?.tests, suite, options?.jobDeadlineMs);
      // A glob that matches nothing must not read as green.
      if (suite && !present && !typeErrors.length && run.tests === 0) throw new Error(`no tests ran for ${suite.tests.join(' ')}`);
    } finally {
      lock.release();
      const finished = suiteTmp.finish();
      leaks = suiteLeaks(finished);
      const note = realLeakNote(finished);
      if (note) console.error(`[camp-merge-suite] ${note}`);
    }
    // A suite that flips core.bare (outside any git step above) is caught here, while the tree still exists.
    await withRepoGitLock(repo, () => restoreCoreBareIfFlipped(repo, head, bareBefore, options));
    return { ...run, ...(leaks.length ? { leaks } : {}), ...(absent.length ? { absent } : {}) };
  } finally {
    try {
      // A suite or deps step that threw skipped the restore above; restore against the original value before the remove step reads it as "before".
      if (added) await withRepoGitLock(repo, () => restoreCoreBareIfFlipped(repo, head, bareBefore, options));
      if (added) await guardedGitStep(repo, head, options, async () => { await removeWorktreeGuarded(tree, { reason: 'merge suite scratch tree', force: 1 }, (a) => exec('git', ['-C', repo, ...a], { env: cleanGitEnv() })).out; });
    } finally {
      try { await removeScratch(scratch); } finally {
        // A suite that flipped core.bare is caught here on every path, a throw from the run or the setup included.
        try { await withRepoGitLock(repo, () => restoreCoreBareIfFlipped(repo, head, bareBefore, options)); } finally {
          const left = (activeSnapshots.get(repo) ?? []).filter((rev, i, all) => i !== all.indexOf(head));
          if (left.length) activeSnapshots.set(repo, left); else activeSnapshots.delete(repo);
        }
      }
    }
  }
}

/** How a static test's failure key starts (parseRun: the file, then the names). GT keys never match. */
const STATIC_KEY_STARTS = DEFAULT_DONE_PRECHECK_STATIC_TESTS.map((file) => `[${JSON.stringify(file)},`);

/** Every line of a static test's message with the run's own paths masked (the two runs use different snapshot dirs);
 *  numbers stay, because a grown one is what the branch added. */
const listedEntries = (message: string): string[] =>
  errorEntries('', message.replace(/(?<![\w.@+-])(?:\/[\w.@+-]+){2,}/g, '<path>').split('\n'));

const maskRunSpecific = (text: string): string => text
  .replace(/(?:\/[\w.@+-]+){2,}/g, '<path>')
  .replace(/\b[0-9a-f]{7,40}\b/gi, '<sha>')
  .replace(/\d+(?:\.\d+)?/g, '<n>')
  .trim();

/** The first line of a failure message with run-specific parts (paths, shas, numbers) masked, so the same break on two runs compares equal. */
export function failureSignature(message: string | undefined): string | undefined {
  return message === undefined ? undefined : maskRunSpecific(message.split('\n')[0]);
}

/** A repo-relative file path: at least one folder and an extension. Absolute and ../ paths differ per run, so they are never items. */
const OFFENDING_ITEM = /(?<![\w.@+/\\~:-])(?!\.\.\/)(?:[\w.@+-]+\/)+[\w.@+-]*\.[A-Za-z]\w*(?![\w@+/-])/g;
/** What may stand between two items of one list. Anything else (words, arrows, line numbers) is not a plain list. */
const ITEM_SEPARATOR = /^[\s,;|'"`*•+-]+$/;
/** Signs that the message names only some of its items. */
const SHORTENED_LIST = /\.{3}|…|···|\b(?:more|others?)\b/i;

export interface OffendingItems { items: string[]; /** Null for one item, which has none. */ separator: string | null; /** The message around the list, unmasked. */ rest: string }

/** The one list of repo files a failure message names, or null when it cannot be read with certainty: no list, two
 *  lists, a repeated item, or a message cut short (an item past the cut would go unseen). */
export function offendingItems(message: string): OffendingItems | null {
  if (message.length >= SUITE_RED_COMPARE_MAX || SHORTENED_LIST.test(message.replace(OFFENDING_ITEM, ''))) return null;
  const found = [...message.matchAll(OFFENDING_ITEM)];
  if (found.length === 0) return null;
  const items = found.map((m) => m[0]);
  if (new Set(items).size !== items.length) return null;
  const endOf = (i: number): number => found[i].index + items[i].length;
  const separators = found.slice(1).map((m, i) => message.slice(endOf(i), m.index));
  if (separators.some((s) => s !== separators[0] || !ITEM_SEPARATOR.test(s))) return null;
  const rest = JSON.stringify([message.slice(0, found[0].index), message.slice(endOf(found.length - 1))]);
  return { items, separator: separators[0] ?? null, rest };
}

/** True when the candidate's failure of a test is one the base already has. When both lists can be read, an item the
 *  base does not name is a new break, and a shorter list is excused only if the text around it is exactly the base's:
 *  an offender the reader does not recognise, or a count, sits in that text. Otherwise the signature decides. */
function baseHasFailure(candidate: string, base: string): boolean {
  const mine = offendingItems(candidate);
  const theirs = offendingItems(base);
  if (mine && theirs) {
    if (mine.items.some((item) => !theirs.items.includes(item))) return false;
    if (mine.items.length < theirs.items.length) return mine.rest === theirs.rest && (mine.separator === null || mine.separator === theirs.separator);
  }
  return failureSignature(candidate) === failureSignature(base);
}

/** Candidate failures that the target does not already have. A must-pass failure is always a regression. A test red
 *  on both sides is excused only when baseHasFailure says so: a new break in a test that was already red is still a
 *  regression. A side with no message cannot be compared, so the test name alone decides.
 *  A static test keeps its first line while its list grows, so its whole message is compared, as in the done precheck. */
export function suiteRegressions(candidate: readonly SuiteFailure[], baseline: readonly SuiteFailure[]): SuiteFailure[] {
  const existing = new Map<string, (string | undefined)[]>();
  for (const failure of baseline) {
    if (failure.comparable && !failure.mustPass) existing.set(failure.key, [...(existing.get(failure.key) ?? []), failure.message]);
  }
  return candidate.filter((failure) => {
    if (failure.mustPass || !failure.comparable) return true;
    const seen = existing.get(failure.key) ?? [];
    const mine = failure.message;
    const listed = STATIC_KEY_STARTS.some((start) => failure.key.startsWith(start));
    const at = seen.findIndex((theirs) => theirs === undefined || mine === undefined
      || (listed ? unmatchedEntries(listedEntries(mine), listedEntries(theirs)).length === 0 : baseHasFailure(mine, theirs)));
    if (at < 0) return true;
    seen.splice(at, 1);
    return false;
  });
}

export interface CoreBareRestoredInfo {
  repo: string;
  revision: string;
  restored: boolean;
}

export interface CampSuiteOptions {
  onCoreBareRestored?: (info: CoreBareRestoredInfo) => void;
  /** Called once a snapshot worktree is added and its deps linked, with how long that took. */
  onSnapshotSetup?: (info: { repo: string; revision: string; setupMs: number }) => void;
  /** Runs the suite on one committed snapshot; tests count runs through it. */
  runSnapshot?: (repo: string, head: string, signal?: AbortSignal, files?: readonly string[]) => Promise<SuiteRun>;
  /** Epoch ms when the outer gate job bound expires (from laneSuiteRun), so runSuite finishes before it. */
  jobDeadlineMs?: number;
  /** Called once per suite run with how its take of the host suite lock went (suiteLock.ts). */
  onSuiteLock?: (info: { held: boolean; waitedMs: number }) => void;
  /** Called after the candidate's run, not a rerun or a base run, with how long each test file took. */
  onRun?: (info: { candidate: string; fileTimes: readonly FileTime[] }) => void;
  /** Aborts the run in flight (the gate job timed out). */
  signal?: AbortSignal;
  /** A project's own tests and type check, in place of Camp's (projects.json `suite`). */
  suite?: ProjectSuite;
  /** Runs only these test files instead of the whole suite (a narrowed batch bisect). */
  files?: readonly string[];
  /** Reruns only the named test files on one snapshot. Absent while runSnapshot is faked, so such tests see no rerun. */
  rerunFiles?: (repo: string, head: string, files: string[]) => Promise<SuiteRun>;
  /** Called once per excused failure; each carries its gate run's shape so the receiver can tell a load event from one flaky test. */
  onSuiteFlake?: (flake: { file: string; test: string; message?: string; /** The whole file ran past the time limit. */ timeout?: boolean; /** Load when it timed out. */ load?: MachineLoad; gateFlakes?: number; gateFileLevelOnly?: boolean; gateIndex?: number; gateFiles?: string[] }) => void;
}

function failureFileAndTest(failure: SuiteFailure): { file: string; test: string } {
  const [file, names] = JSON.parse(failure.key) as [string, string[]];
  return { file, test: names.join(' > ') };
}

/** How one file came out of a run of named files. It is green only when each test of `failed` in it was seen passing. A file that hit the time limit did not finish, whatever assertions failed before it: 'timeout', never 'red'. A run that ran nothing, or counted a failure it did not pin to one of its files, proves nothing. */
function fileOutcome(run: SuiteRun, files: readonly string[], file: string, failed: readonly SuiteFailure[] = []): 'green' | 'timeout' | 'red' | 'absent' | 'untrusted' {
  if (run.absent?.includes(file)) return 'absent';
  const attributed = run.failures.length > 0 || run.failed === 0;
  if (run.tests === 0 || !attributed || !run.failures.every((failure) => files.includes(failureFileAndTest(failure).file))) return 'untrusted';
  const own = run.failures.filter((failure) => failureFileAndTest(failure).file === file);
  if (own.length) return own.some((failure) => failure.timeout) ? 'timeout' : 'red';
  const passed = new Set(run.passed);
  // A whole-file failure names no test, so the file running clean is all there is to see.
  return failed.every((failure) => failure.fileLevel || failureFileAndTest(failure).file !== file || passed.has(failure.key)) ? 'green' : 'untrusted';
}
const RERUN_ERROR_MAX = 300;

const BASELINE_CACHE_SIZE = 8;
interface BaselineEntry { promise: Promise<SuiteRun>; controller: AbortController; holders: number; settled: boolean }
const baselineRuns = new Map<string, BaselineEntry>();

/** A base commit's failures in a set of test files depend on that sha and those files alone, so candidates red in the same files of one base share one run.
 *  A failed run is dropped so the next candidate retries it. Each caller holds the run and must call release();
 *  the last release of a run still going aborts it and drops it, so it never lingers as a result. */
function baselineRun(repo: string, base: string, files: readonly string[], run: (signal: AbortSignal) => Promise<SuiteRun>): { promise: Promise<SuiteRun>; release: () => void } {
  const key = [repo, base, ...files].join('\0');
  let entry = baselineRuns.get(key);
  if (!entry) {
    const controller = new AbortController();
    const fresh: BaselineEntry = { promise: run(controller.signal), controller, holders: 0, settled: false };
    entry = fresh;
    baselineRuns.set(key, fresh);
    fresh.promise.then(() => { fresh.settled = true; }, () => { fresh.settled = true; if (baselineRuns.get(key) === fresh) baselineRuns.delete(key); });
    while (baselineRuns.size > BASELINE_CACHE_SIZE) baselineRuns.delete(baselineRuns.keys().next().value as string);
  }
  const held = entry;
  held.holders++;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    if (--held.holders > 0 || held.settled) return;
    if (baselineRuns.get(key) === held) baselineRuns.delete(key);
    held.controller.abort();
  };
  return { promise: held.promise, release };
}

export function clearBaselineRuns(): void {
  baselineRuns.clear();
}

const leakFiles = (leaks: readonly SuiteLeak[] | undefined): string[] => [...new Set((leaks ?? []).flatMap((leak) => leak.file ?? []))].sort();

/** The leaks the candidate caused: one no test file owns (nothing clears the candidate), one from a test file it changed,
 *  or one an untouched file makes beyond the base's own leaks, when a rerun of the candidate goes beyond them too (a
 *  change under src/ or test-support/ caused it). Folders are compared one by one, so a file that already leaks on the
 *  base cannot cover a new leak. Any other leak is the target's or a flake. A rerun that cannot run throws, so the gate
 *  reports that it could not verify instead of guessing. */
async function blamedLeaks(plan: CampSuitePlan, leaks: readonly SuiteLeak[], rerun: ((files: string[]) => Promise<SuiteRun>) | undefined, onBase: (files: string[]) => Promise<SuiteRun>): Promise<SuiteLeak[]> {
  const { stdout } = leaks.some((leak) => leak.file)
    ? await exec('git', ['-C', plan.repo, 'diff', '--name-only', '--no-renames', '-z', `${plan.base}...${plan.candidate}`], { env: cleanGitEnv() })
    : { stdout: '' };
  const changed = new Set(stdout.split('\0'));
  const untouched = leakFiles(leaks).filter((file) => !changed.has(file));
  const again = rerun && untouched.length ? (await rerun(untouched)).leaks ?? [] : [];
  const repeated = leakFiles(again).filter((file) => untouched.includes(file));
  const target = repeated.length ? (await onBase(repeated)).leaks ?? [] : [];
  const beyondAgain = leakFiles(leaksBeyond(again, target));
  const beyond = new Set(leaksBeyond(leaks, target).filter((leak) => leak.file && beyondAgain.includes(leak.file)));
  return leaks.filter((leak) => !leak.file || changed.has(leak.file) || beyond.has(leak));
}

/** Run the gate on committed snapshots, leaving both live checkouts available. */
export async function runCampMergeSuite(plan: CampSuitePlan, options?: CampSuiteOptions): Promise<CampSuiteResult> {
  let revision = plan.candidate;
  let reds: SuiteRedFile[] = [];
  let onlyTimeouts = false;
  try {
    const node = await suiteNodeAsync();
    const jobDeadlineMs = options?.jobDeadlineMs ?? Date.now() + CAMP_SUITE_JOB_BOUND_MS;
    const snapshotOptions = options?.jobDeadlineMs === undefined ? { ...options, jobDeadlineMs } : options;
    const snapshot = options?.runSnapshot ?? ((repo: string, head: string, signal?: AbortSignal, files?: readonly string[]) => runSnapshot(node, repo, head, snapshotOptions, signal, files));
    const suite = options?.suite;
    const command = options?.files ? `node --test ${options.files.join(' ')}`
      : suite ? `${suite.typecheck ? `tsc --noEmit -p ${suite.typecheck} clean; ` : ''}node --test ${suite.tests.join(' ')}` : SUITE_COMMAND;
    const rerunFiles = options?.rerunFiles ?? (options?.runSnapshot ? undefined : (repo: string, head: string, files: string[]) => runSnapshot(node, repo, head, snapshotOptions, options?.signal, files));
    const onBase = async (redFiles: readonly string[]): Promise<SuiteRun> => {
      if (options?.signal?.aborted) throw deadlineError(options.signal.reason) ?? new Error('the suite run was aborted');
      const files = [...new Set(redFiles)].sort();
      revision = plan.base;
      const baseline = baselineRun(plan.repo, plan.base, files, (signal) => snapshot(plan.repo, plan.base, signal, files));
      baseline.promise.catch(() => undefined);
      const onAbort = (): void => baseline.release();
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        return await baseline.promise;
      } finally {
        options?.signal?.removeEventListener('abort', onAbort);
        baseline.release();
      }
    };
    // One suite at a time: candidate, then the rerun of its red files, then the base, each only if the one before left failures.
    // Only the candidate is type checked: a red target must not stop the branch that fixes it.
    const candidate = suite?.typecheck && !options?.runSnapshot
      ? await runSnapshot(node, plan.repo, revision, snapshotOptions, options?.signal, options?.files, suite.typecheck)
      : await snapshot(plan.repo, revision, options?.signal, options?.files);
    if (candidate.typeErrors?.length) {
      const failing = [`typecheck: ${candidate.typeErrors[0]}`];
      return { ok: false, reason: `Type check (${suite?.typecheck}) failed on ${revision.slice(0, 8)}:\n${candidate.typeErrors.slice(0, TYPE_ERRORS_NAMED).join('\n')}`, failing };
    }
    options?.onRun?.({ candidate: plan.candidate, fileTimes: candidate.fileTimes ?? [] });
    const fileOf = (failure: SuiteFailure): string => failureFileAndTest(failure).file;
    reds = [...new Set(candidate.failures.map(fileOf))].map((file) => ({ file, timeout: candidate.failures.some((failure) => failure.timeout && fileOf(failure) === file), rerun: 'not-run' as const }));
    const redOf = (file: string): SuiteRedFile | undefined => reds.find((red) => red.file === file);
    if (candidate.leaks?.length) {
      const blamed = await blamedLeaks(plan, candidate.leaks, rerunFiles && ((files) => rerunFiles(plan.repo, plan.candidate, files)), onBase);
      revision = plan.candidate;
      const excused = candidate.leaks.filter((leak) => !blamed.includes(leak));
      const gateFiles = leakFiles(excused);
      gateFiles.forEach((file, gateIndex) => options?.onSuiteFlake?.({
        file, test: excused.filter((leak) => leak.file === file).map(suiteLeakLabel).join(', '), gateFlakes: gateFiles.length, gateIndex, gateFiles
      }));
      if (blamed.length) return { ok: false, reason: `Full Camp suite on ${revision.slice(0, 8)}: ${leaksDetail(blamed)}`, failing: blamed.map(suiteLeakLabel), ...(reds.length ? { reds } : {}) };
    }
    if (candidate.failures.length === 0) {
      return { ok: true, line: `${command}: ${candidate.tests} tests, ${candidate.failed} failed` };
    }
    let failures = candidate.failures;
    const reportFlakes = (excused: readonly SuiteFailure[]): void => {
      const found = excused.map((failure) => ({ ...failureFileAndTest(failure), ...(failure.message ? { message: failure.message.replace(/\s+/g, ' ').trim() } : {}), ...(failure.timeout ? { timeout: true, ...(failure.load ? { load: failure.load } : {}) } : {}) }));
      // The load signals count distinct files: one file with many failing tests is one flake, not a load event.
      const gateFiles = [...new Set(found.map((g) => g.file))];
      const gateFileLevelOnly = excused.every((failure) => failure.fileLevel);
      found.forEach((f, gateIndex) => options?.onSuiteFlake?.({ ...f, gateFlakes: gateFiles.length, gateFileLevelOnly, gateIndex, gateFiles }));
    };
    const greenOnRerun = (count: number): CampSuiteResult => ({ ok: true, line: `${command}: ${candidate.tests} tests, ${candidate.failed} failed (${count} flaky, green on rerun)`, reds });
    const flaky = failures.filter((failure) => !failure.mustPass);
    let excusedCount = 0;
    if (rerunFiles && flaky.length) {
      const files = [...new Set(flaky.map(fileOf))];
      try {
        const rerun = await rerunFiles(plan.repo, plan.candidate, files);
        // A file is green only if the rerun ran tests and reported no failure in it, a crash included: a crash
        // carries a different key, so absence of the original key proves nothing. Files are judged one by one, so a
        // file red on the target too cannot hold back another file's flake; a failure the rerun counted but did not
        // pin to one of its files leaves every file unproven.
        for (const file of files) {
          const outcome = fileOutcome(rerun, files, file, flaky);
          Object.assign(redOf(file) ?? {}, { rerun: outcome === 'absent' ? 'untrusted' : outcome });
        }
        const excused = flaky.filter((failure) => redOf(fileOf(failure))?.rerun === 'green');
        // A timed-out file that finishes red on the rerun is judged by its assertions alone; one that times out again keeps both.
        const finished = reds.filter((red) => red.timeout && red.rerun === 'red').map((red) => red.file);
        const reached = reds.filter((red) => red.timeout && ['red', 'timeout'].includes(red.rerun)).map((red) => red.file);
        const kept = failures.filter((failure) => !excused.includes(failure) && !(failure.timeout && finished.includes(fileOf(failure))));
        // A dropped or kept timeout never hides the same test's assertion red: a session timeout shares its key.
        const known = new Set(kept.filter((failure) => !failure.timeout).map((failure) => failure.key));
        failures = [
          ...kept,
          ...rerun.failures.filter((failure) => !failure.timeout && reached.includes(fileOf(failure)) && !known.has(failure.key))
        ];
        excusedCount = excused.length;
        reportFlakes(excused);
        if (failures.length === 0) return greenOnRerun(excusedCount);
      } catch (error) {
        const rerunError = (error instanceof Error ? error.message : String(error)).slice(0, RERUN_ERROR_MAX);
        for (const file of files) Object.assign(redOf(file) ?? {}, { rerun: 'error', rerunError });
        console.error(`[camp-merge-suite] rerun of failing files failed: ${rerunError}`);
      }
    }
    // Card 693: a whole-file timeout blames the branch only when the target finishes the file between branch runs that do not.
    const timeouts = failures.filter((failure) => failure.timeout);
    const judged = failures.filter((failure) => !failure.timeout);
    onlyTimeouts = timeouts.length > 0 && judged.length === 0;
    const hung = [...new Set(timeouts.filter((failure) => !failure.mustPass && redOf(fileOf(failure))?.rerun === 'timeout').map(fileOf))];
    // Only a failure the base can excuse needs the base, and only its file needs to run there.
    const excusable = judged.filter((failure) => failure.comparable && !failure.mustPass);
    let baseFailures: readonly SuiteFailure[] = [];
    const baseFiles = [...new Set([...excusable.map(fileOf), ...hung])].sort();
    if (baseFiles.length) {
      const base = await onBase(baseFiles);
      baseFailures = base.failures;
      for (const file of hung) Object.assign(redOf(file) ?? {}, { target: fileOutcome(base, baseFiles, file) });
      revision = plan.candidate;
    }
    let regressions = suiteRegressions(judged, baseFailures);
    const confirmFiles = hung.filter((file) => ['green', 'red', 'absent'].includes(redOf(file)?.target ?? ''));
    let open = timeouts;
    if (!regressions.length && confirmFiles.length) {
      if (options?.signal?.aborted) throw deadlineError(options.signal.reason) ?? new Error('the suite run was aborted');
      try {
        const confirm = await snapshot(plan.repo, plan.candidate, options?.signal, confirmFiles);
        for (const file of confirmFiles) {
          const outcome = fileOutcome(confirm, confirmFiles, file, timeouts);
          Object.assign(redOf(file) ?? {}, { confirm: outcome === 'absent' ? 'untrusted' : outcome });
        }
        const confirmed = (failure: SuiteFailure): string | undefined => redOf(fileOf(failure))?.confirm;
        const cleared = timeouts.filter((failure) => confirmed(failure) === 'green');
        excusedCount += cleared.length;
        if (cleared.length) reportFlakes(cleared);
        regressions = [
          ...timeouts.filter((failure) => confirmed(failure) === 'timeout'),
          ...suiteRegressions(confirm.failures.filter((failure) => ['red', 'timeout'].includes(confirmed(failure) ?? '') && !failure.timeout), baseFailures)
        ];
        open = timeouts.filter((failure) => !['green', 'timeout', 'red'].includes(confirmed(failure) ?? ''));
      } catch (error) {
        if (options?.signal?.aborted) throw error;
        for (const file of confirmFiles) Object.assign(redOf(file) ?? {}, { confirm: 'error' });
        console.error(`[camp-merge-suite] confirming run of timed-out files failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (regressions.length) {
      const baseKeys = new Set(baseFailures.map((failure) => failure.key));
      const redOnTarget = regressions.filter((failure) => failure.comparable && !failure.mustPass && baseKeys.has(failure.key)).map(({ label }) => label);
      return { ok: false, reason: `${options?.files ? 'Camp suite on the failing files' : 'Full Camp suite'} found regressions against ${plan.base.slice(0, 8)}:\n${regressions.map(({ label }) => `- ${label}`).join('\n')}`, failing: regressions.map(({ label }) => label), ...(redOnTarget.length ? { redOnTarget } : {}), messages: regressions.flatMap(({ label, message }) => message ? [{ label, message: message.slice(0, SUITE_RED_MESSAGE_MAX) }] : []), ...(regressions.some((failure) => failure.unowned) ? {} : { files: [...new Set(regressions.map(fileOf))] }), reds };
    }
    if (open.length) return { ok: false, unverified: true, reason: `Full Camp suite could not verify ${plan.candidate.slice(0, 8)}: whole test files ran past the time limit: ${[...new Set(open.map(fileOf))].join(', ')}`, failing: [], reds };
    if (!judged.length) return greenOnRerun(excusedCount);
    return { ok: true, line: `${command}: ${candidate.tests} tests, ${candidate.failed} failed (also failing on target)`, reds };
  } catch (error) {
    const killed = error instanceof SuiteKilledError && revision === plan.candidate && error.unfinished.length ? error : undefined;
    if (killed && !reds.length) reds = killed.unfinished.map((file) => ({ file, timeout: true, rerun: 'not-run' as const }));
    return { ok: false, ...(killed?.atLimit ? { killed: killed.unfinished } : {}), reason: `Full Camp suite could not verify ${revision.slice(0, 8)}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`, failing: [], ...(revision === plan.base && plan.base !== plan.candidate ? { onTarget: true as const } : {}), ...(onlyTimeouts ? { unverified: true as const } : {}), ...(reds.length ? { reds } : {}) };
  }
}
