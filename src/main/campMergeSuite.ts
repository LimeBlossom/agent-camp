import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, readdir, rm, rmdir } from 'node:fs/promises';
import { campTempDirAsync } from './campTempDir';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { inBackgroundPriority } from './agentScope';
import { DEFAULT_TEST_TIMEOUT_SEC } from './mergePreflight';
import { cleanGitEnv, suiteNodeAsync } from './suiteNode';
import { suiteIncompleteReason } from './suiteCompletion';
import { acquireSuiteLock, SUITE_LOCK_OFF } from './suiteLock';
import { leakDetail, openSuiteTmp, realLeakNote, type SuiteTmp } from './suiteTmp';
import { linkWorktreeDeps } from './worktreeDeps';
import type { GateResolution } from './gateResolution';
import type { TargetHeld } from './targetUpstream';

export interface CampSuitePlan {
  repo: string;
  candidate: string;
  base: string;
  /** Set when `candidate` is a scratch rebase of this worker tip that left the worker's checked-out ref alone: the merge lands `candidate` only while the fetched tip is still this one. */
  rebasedFrom?: string;
  /** Set when `candidate` resolved a real conflict at the gate (gateConflict.ts): the record the card keeps. */
  resolution?: GateResolution;
}

/** A verdict: a green line, or a decline with its prose reason for the mail and the typed names of the failing tests
 *  (empty when the suite could not verify at all). The card records the names, never a parse of the reason. */
/** A temp folder the candidate's suite left behind: the candidate's to fix, so it is a named red like a failing test. */
export class SuiteLeakError extends Error {
  constructor(message: string, readonly leaks: readonly string[]) { super(message); }
}
export const suiteLeakLabel = (folder: string): string => `suite temp leak: ${folder}`;
export type CampSuiteResult = { ok: true; line: string } | { ok: false; reason: string; failing: string[]; /** Card 601: the failing tests the target is red on too (not caused by the candidate), the only ones a fix card is filed for. */ redOnTarget?: string[]; messages?: SuiteRedMessage[]; /** The test files of the failing tests, for a bisect that reruns only them. */ files?: string[]; /** The target's run could not verify, not the candidate's: the hold does not charge the branch. */ onTarget?: true };
/** A declined red test with the assertion message node reported, for the gate log (never mailed). */
export interface SuiteRedMessage { label: string; message: string }
export const SUITE_RED_MESSAGE_MAX = 600;
/** `conflict` marks a failed rebase that stopped with unmerged paths (a real conflict), as opposed to one that could not run at all. */
export interface CampSuiteConflict { files: string[] }
export type CampSuiteEvidence = CampSuitePlan & ({ result: CampSuiteResult } | { rebaseFailure: string; conflict?: CampSuiteConflict; targetHeld?: TargetHeld });

import { execInGroup } from './jobDeadline';
import type { FileTime } from './suiteRowFields';
const exec = promisify(execFile);
/** Per-test limit: the slowest test in a green full run took 28.6 s under 16-way load (card 852), so 120 s is about 4x that. */
export const SUITE_TEST_TIMEOUT_MS = 120_000;
const SUITE_COMMAND = `node --test --test-timeout=${SUITE_TEST_TIMEOUT_MS} test/*.test.cjs`;
const TEST_CONCURRENCY = 16;
const SUITE_GLOB = 'test/*.test.cjs';
// Use Node's test events so a log line printed by a test cannot be mistaken for a verdict.
export const REPORTER = `data:text/javascript,${encodeURIComponent(`
export default async function* (events) {
  for await (const { type, data } of events) {
    if (type === 'test:summary' && !data.file) {
      yield JSON.stringify({ type, counts: data.counts }) + '\\n';
    } else if (type === 'test:complete' && data.nesting === 0 && data.file?.endsWith(data.name)) {
      yield JSON.stringify({ type: 'file-time', file: data.file, ms: data.details?.duration_ms }) + '\\n';
    } else if (type === 'test:start' || type === 'test:fail') {
      const { name, nesting, file, todo } = data;
      const { failureType, exitCode, signal, message: errorMessage, cause } = data.details?.error ?? {};
      const message = String(cause?.message ?? errorMessage ?? '').slice(0, ${SUITE_RED_MESSAGE_MAX});
      yield JSON.stringify({ type, name, nesting, file, failureType, exitCode, signal, todo, message }) + '\\n';
    }
  }
}
`)}`;

export interface SuiteFailure { key: string; label: string; comparable: boolean; mustPass: boolean; message?: string; /** The failure is the whole test file (it exited, or its file-level test timed out), not one assertion. */ fileLevel?: boolean }

export interface SuiteRun {
  tests: number;
  failed: number;
  failures: SuiteFailure[];
  fileTimes?: FileTime[];
}

/** Test files that must pass on every merge: a red base never excuses them, because the Boss's MCP server
 *  would not start (card camp-mcp-server-electron-crash-r2: the same 8 load failures passed the gate as "also failing on target"). */
export const MUST_PASS_TEST_FILES: ReadonlySet<string> = new Set([
  'test/camp-mcp-server-load.test.cjs',
  'test/camp-mcp-graph-no-electron.test.cjs'
]);

export function parseRun(cwd: string, stdout: string, status: number): SuiteRun {
  const failures: SuiteFailure[] = [];
  const ancestry: string[] = [];
  const fileTimes: FileTime[] = [];
  let summary: { tests: number; failed: number } | undefined;
  for (const line of stdout.trim().split('\n')) {
    const event = JSON.parse(line);
    if (event.type === 'test:summary') {
      summary = event.counts;
    } else if (event.type === 'file-time') {
      fileTimes.push([relative(cwd, resolve(cwd, event.file)), event.ms]);
    } else if (event.type === 'test:start') {
      ancestry.length = event.nesting;
      ancestry.push(event.name);
    } else if (event.type === 'test:fail' && event.failureType !== 'subtestsFailed' && !event.todo) {
      // A todo test that fails is node's expected failure: it is not a failure of this suite.
      const file = relative(cwd, resolve(cwd, event.file || '.'));
      const names = [...ancestry.slice(0, event.nesting), event.name];
      const fileExited = event.exitCode !== undefined || !!event.signal;
      const label = fileExited ? `${file} (test file exited)` : `${file}: ${names.join(' > ')}`;
      const comparable = event.failureType === 'testCodeFailure' && !fileExited;
      const fileLevel = fileExited || (names.length === 1 && !!event.file && resolve(cwd, event.name) === resolve(cwd, event.file));
      failures.push({ key: JSON.stringify([file, names]), label, comparable, fileLevel, mustPass: MUST_PASS_TEST_FILES.has(file), ...(event.message ? { message: event.message } : {}) });
    }
  }
  const totals = summary && { tests: summary.tests, failed: summary.failed };
  const incomplete = suiteIncompleteReason({ totals, exitStatus: status, failures: failures.length });
  if (incomplete || !totals) throw new Error(`the test runner did not report a complete suite: ${incomplete ?? 'no plan line: it printed no totals'}`);
  return { tests: totals.tests, failed: totals.failed, failures, ...(fileTimes.length ? { fileTimes } : {}) };
}

/** The `node --test` arguments of a gate run. A test over the timeout fails red (testTimeoutFailure) naming itself. */
export function suiteTestArgs(files: readonly string[] = [SUITE_GLOB], timeoutMs = SUITE_TEST_TIMEOUT_MS): string[] {
  return ['--test', `--test-concurrency=${TEST_CONCURRENCY}`, `--test-timeout=${timeoutMs}`, `--test-reporter=${REPORTER}`, ...files];
}

async function runSuite(node: string, cwd: string, suiteTmp: SuiteTmp, signal?: AbortSignal, files: readonly string[] = [SUITE_GLOB]): Promise<SuiteRun> {
  const env = cleanGitEnv();
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  env.TMPDIR = suiteTmp.dir;
  Object.assign(env, suiteTmp.env);
  // This run is the lock's holder: a suite one of its tests starts must not wait on it.
  env.CAMP_SUITE_LOCK = SUITE_LOCK_OFF;
  const args = [...suiteTmp.nodeArgs, ...suiteTestArgs(files)];
  let stdout: string;
  let status = 0;
  let stderr: string;
  try {
    const run = inBackgroundPriority(node, args);
    ({ stdout, stderr } = await execInGroup(run.file, run.args, { cwd, env, timeoutMs: DEFAULT_TEST_TIMEOUT_SEC * 1000, signal }));
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean; aborted?: boolean; signal?: string | null };
    if (failure.aborted) throw new Error('the suite run was aborted');
    // exec kills the run at its timeout (killed, with no string code); a signal ends it the same way.
    const timedOut = failure.killed === true && typeof failure.code !== 'string';
    if (timedOut || (failure.signal && failure.code === undefined)) {
      const reason = suiteIncompleteReason({ exitStatus: null, signal: failure.signal, timedOut, failures: 0 });
      throw new Error(`the test runner did not report a complete suite: ${reason}`);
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
  await rm(scratch, { recursive: true, force: true });
}

export async function runSnapshot(node: string, repo: string, head: string, options?: CampSuiteOptions, signal?: AbortSignal, files?: readonly string[]): Promise<SuiteRun> {
  const scratch = await campTempDirAsync('merge-suite');
  const tree = join(scratch, 'snapshot');
  activeSnapshots.set(repo, [...(activeSnapshots.get(repo) ?? []), head]);
  const bareBefore = await readCoreBare(repo);
  let added = false;
  let leak: string | null = null;
  let leaked: readonly string[] = [];
  try {
    const setupStart = Date.now();
    await guardedGitStep(repo, head, options, () => exec('git', ['-C', repo, 'worktree', 'add', '--quiet', '--detach', tree, head], { env: cleanGitEnv() }));
    added = true;
    const deps = await linkWorktreeDeps(repo, tree);
    if (!deps.ok) throw new Error(deps.error);
    options?.onSnapshotSetup?.({ repo, revision: head, setupMs: Date.now() - setupStart });
    // A base snapshot can predate a test file the candidate added: node fails the whole run on a missing file.
    const present = files?.filter((file) => existsSync(join(tree, file)));
    if (present && present.length === 0) return { tests: 0, failed: 0, failures: [] };
    const lock = await acquireSuiteLock({ signal });
    options?.onSuiteLock?.({ held: lock.held, waitedMs: lock.waitedMs });
    const suiteTmp = openSuiteTmp(scratch, tree);
    let run: SuiteRun;
    try { run = await runSuite(node, tree, suiteTmp, signal, present); } finally {
      lock.release();
      const finished = suiteTmp.finish();
      leak = leakDetail(finished);
      leaked = finished.leaks;
      const note = realLeakNote(finished);
      if (note) console.error(`[camp-merge-suite] ${note}`);
    }
    // A leak is the candidate's to fix, so it stops the merge; on the baseline run it is only logged.
    // A suite that flips core.bare (outside any git step above) is caught here, while the tree still exists.
    await withRepoGitLock(repo, () => restoreCoreBareIfFlipped(repo, head, bareBefore, options));
    if (leak && options?.failOnLeak !== false) throw new SuiteLeakError(leak, leaked);
    if (leak) console.error(`[camp-merge-suite] ${leak}`);
    return run;
  } finally {
    try {
      // A suite or deps step that threw skipped the restore above; restore against the original value before the remove step reads it as "before".
      if (added) await withRepoGitLock(repo, () => restoreCoreBareIfFlipped(repo, head, bareBefore, options));
      if (added) await guardedGitStep(repo, head, options, () => exec('git', ['-C', repo, 'worktree', 'remove', '--force', tree], { env: cleanGitEnv() }));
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

/** A failure message with run-specific parts (paths, shas, numbers) masked, so the same break on two runs compares equal. */
export function failureSignature(message: string | undefined): string | undefined {
  if (message === undefined) return undefined;
  return message.split('\n')[0]
    .replace(/(?:\/[\w.@+-]+){2,}/g, '<path>')
    .replace(/\b[0-9a-f]{7,40}\b/gi, '<sha>')
    .replace(/\d+(?:\.\d+)?/g, '<n>')
    .trim();
}

/** Candidate failures that the target does not already have. A must-pass failure is always a regression. A test red
 *  on both sides is excused only when both runs failed it with the same signature: a new break in a test that was
 *  already red is still a regression. A side with no message cannot be compared, so the test name alone decides. */
export function suiteRegressions(candidate: readonly SuiteFailure[], baseline: readonly SuiteFailure[]): SuiteFailure[] {
  const existing = new Map<string, (string | undefined)[]>();
  for (const failure of baseline) {
    if (failure.comparable && !failure.mustPass) existing.set(failure.key, [...(existing.get(failure.key) ?? []), failureSignature(failure.message)]);
  }
  return candidate.filter((failure) => {
    if (failure.mustPass || !failure.comparable) return true;
    const seen = existing.get(failure.key) ?? [];
    const mine = failureSignature(failure.message);
    const at = seen.findIndex((sig) => sig === undefined || mine === undefined || sig === mine);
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
  /** Default true. The baseline run passes false: a leak there is not the candidate's. */
  failOnLeak?: boolean;
  onCoreBareRestored?: (info: CoreBareRestoredInfo) => void;
  /** Called once a snapshot worktree is added and its deps linked, with how long that took. */
  onSnapshotSetup?: (info: { repo: string; revision: string; setupMs: number }) => void;
  /** Runs the suite on one committed snapshot; tests count runs through it. */
  runSnapshot?: (repo: string, head: string, signal?: AbortSignal, files?: readonly string[]) => Promise<SuiteRun>;
  /** Called once per suite run with how its take of the host suite lock went (suiteLock.ts). */
  onSuiteLock?: (info: { held: boolean; waitedMs: number }) => void;
  /** Called after the candidate's run, not a rerun or a base run, with how long each test file took. */
  onRun?: (info: { candidate: string; fileTimes: readonly FileTime[] }) => void;
  /** Aborts the run in flight (the gate job timed out). */
  signal?: AbortSignal;
  /** Runs only these test files instead of the whole suite (a narrowed batch bisect). */
  files?: readonly string[];
  /** Reruns only the named test files on one snapshot. Absent while runSnapshot is faked, so such tests see no rerun. */
  rerunFiles?: (repo: string, head: string, files: string[]) => Promise<SuiteRun>;
  /** Called once per failure a green rerun excused, so a flake never passes unseen. */
  /** Called once per excused failure; each carries its gate run's shape so the receiver can tell a load event from one flaky test. */
  onSuiteFlake?: (flake: { file: string; test: string; gateFlakes?: number; gateFileLevelOnly?: boolean; gateIndex?: number; gateFiles?: string[] }) => void;
}

function failureFileAndTest(failure: SuiteFailure): { file: string; test: string } {
  const [file, names] = JSON.parse(failure.key) as [string, string[]];
  return { file, test: names.join(' > ') };
}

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
/** Run the gate on committed snapshots, leaving both live checkouts available. */
export async function runCampMergeSuite(plan: CampSuitePlan, options?: CampSuiteOptions): Promise<CampSuiteResult> {
  let revision = plan.candidate;
  try {
    const node = await suiteNodeAsync();
    const snapshot = options?.runSnapshot ?? ((repo: string, head: string, signal?: AbortSignal, files?: readonly string[]) => runSnapshot(node, repo, head, options, signal, files));
    const command = options?.files ? `node --test ${options.files.join(' ')}` : SUITE_COMMAND;
    const baselineSnapshot = options?.runSnapshot ?? ((repo: string, head: string, signal?: AbortSignal, files?: readonly string[]) => runSnapshot(node, repo, head, { ...options, failOnLeak: false }, signal, files));
    // One suite at a time: candidate, then the rerun of its red files, then the base, each only if the one before left failures.
    const candidate = await snapshot(plan.repo, revision, options?.signal, options?.files);
    options?.onRun?.({ candidate: plan.candidate, fileTimes: candidate.fileTimes ?? [] });
    if (candidate.failures.length === 0) {
      return { ok: true, line: `${command}: ${candidate.tests} tests, ${candidate.failed} failed` };
    }
    let failures = candidate.failures;
    const rerunFiles = options?.rerunFiles ?? (options?.runSnapshot ? undefined : (repo: string, head: string, files: string[]) => runSnapshot(node, repo, head, { ...options, failOnLeak: false }, options?.signal, files));
    const flaky = failures.filter((failure) => !failure.mustPass);
    if (rerunFiles && flaky.length) {
      try {
        const files = [...new Set(flaky.map((failure) => failureFileAndTest(failure).file))];
        const rerun = await rerunFiles(plan.repo, plan.candidate, files);
        // A file is green only if the rerun ran tests and reported no failure in it, a crash included: a crash
        // carries a different key, so absence of the original key proves nothing. Files are judged one by one, so a
        // file red on the target too cannot hold back another file's flake; a failure the rerun counted but did not
        // pin to one of its files leaves every file unproven.
        const stillRed = new Set(rerun.failures.map((failure) => failureFileAndTest(failure).file));
        const attributed = rerun.failures.length > 0 || rerun.failed === 0;
        const trusted = rerun.tests > 0 && attributed && [...stillRed].every((file) => files.includes(file));
        const excused = flaky.filter((failure) => trusted && !stillRed.has(failureFileAndTest(failure).file));
        failures = failures.filter((failure) => !excused.includes(failure));
        const found = excused.map(failureFileAndTest);
        // The load signals count distinct files: one file with many failing tests is one flake, not a load event.
        const gateFiles = [...new Set(found.map((g) => g.file))];
        const gateFileLevelOnly = excused.every((failure) => failure.fileLevel);
        found.forEach((f, gateIndex) => options?.onSuiteFlake?.({ ...f, gateFlakes: gateFiles.length, gateFileLevelOnly, gateIndex, gateFiles }));
        if (failures.length === 0) {
          return { ok: true, line: `${command}: ${candidate.tests} tests, ${candidate.failed} failed (${excused.length} flaky, green on rerun)` };
        }
      } catch (error) {
        console.error(`[camp-merge-suite] rerun of failing files failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Only a failure the base can excuse needs the base, and only its file needs to run there.
    const excusable = failures.filter((failure) => failure.comparable && !failure.mustPass);
    let baseFailures: readonly SuiteFailure[] = [];
    if (excusable.length) {
      if (options?.signal?.aborted) throw new Error('the suite run was aborted');
      const files = [...new Set(excusable.map((failure) => failureFileAndTest(failure).file))].sort();
      revision = plan.base;
      const baseline = baselineRun(plan.repo, plan.base, files, (signal) => baselineSnapshot(plan.repo, plan.base, signal, files));
      baseline.promise.catch(() => undefined);
      const onAbort = (): void => baseline.release();
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        baseFailures = (await baseline.promise).failures;
      } finally {
        options?.signal?.removeEventListener('abort', onAbort);
        baseline.release();
      }
    }
    const regressions = suiteRegressions(failures, baseFailures);
    const baseKeys = new Set(baseFailures.map((failure) => failure.key));
    const redOnTarget = regressions.filter((failure) => failure.comparable && !failure.mustPass && baseKeys.has(failure.key)).map(({ label }) => label);
    return regressions.length
      ? { ok: false, reason: `${options?.files ? 'Camp suite on the failing files' : 'Full Camp suite'} found regressions against ${plan.base.slice(0, 8)}:\n${regressions.map(({ label }) => `- ${label}`).join('\n')}`, failing: regressions.map(({ label }) => label), ...(redOnTarget.length ? { redOnTarget } : {}), messages: regressions.flatMap(({ label, message }) => message ? [{ label, message }] : []), files: [...new Set(regressions.map((failure) => failureFileAndTest(failure).file))] }
      : { ok: true, line: `${command}: ${candidate.tests} tests, ${candidate.failed} failed (also failing on target)` };
  } catch (error) {
    if (error instanceof SuiteLeakError) return { ok: false, reason: `Full Camp suite on ${revision.slice(0, 8)}: ${error.message}`, failing: error.leaks.map(suiteLeakLabel) };
    return { ok: false, reason: `Full Camp suite could not verify ${revision.slice(0, 8)}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`, failing: [], ...(revision === plan.base && plan.base !== plan.candidate ? { onTarget: true as const } : {}) };
  }
}
