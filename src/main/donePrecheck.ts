import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { CAMP_TEMP_PREFIX, campTempDir, isOrphan, processCwds } from './campTempDir';
import { removeTreeSync } from './removeTree';
import { cardBaseAsync } from './cardRange';
import { changedTests, exec, runEnv } from './redOnBase';
import { cleanGitEnv, gitTextEnv, suiteNode } from './suiteNode';
import {
  DONE_PRECHECK_CACHE_MAX, DONE_PRECHECK_CONCURRENCY, DONE_PRECHECK_GIT_TIMEOUT_MS, DONE_PRECHECK_TEST_TIMEOUT_MS,
  precheckVerdict, type PrecheckLane, type PrecheckVerdict, type RebaseResult, type TestRunResult
} from './donePrecheckVerdict';
import { newStaticFailures, staticTestList, type StaticRunResult } from './donePrecheckStatic';
import { removeWorktreeGuarded } from './worktreeGuard';
import { fenceHost } from './hostFence';

export interface PrecheckJob {
  repo: string;
  branch: string;
  /** The branch tip the worker is handing off. */
  head: string;
  target: string;
  /** The target tip the branch is rebased onto. */
  targetHead: string;
  lane: PrecheckLane;
}

export interface PrecheckOptions {
  /** Where the throwaway done-precheck-* dirs go; os.tmpdir() by default. */
  tmpRoot?: string;
  testTimeoutMs?: number;
  /** The tree-scanning tests to run whatever the branch changed; see staticTestList for unset. */
  staticTests?: unknown;
  /** Static runs of target tips, shared so each (target sha, file) runs once. */
  baseRuns?: BaseRuns;
}

/** A static test on a target tip: its red run, or why there is none to compare with. */
type BaseRun = { output: string; tree: string } | 'green' | 'absent' | 'unknown';
export type BaseRuns = Map<string, Promise<BaseRun>>;

const PRECHECK_KIND = 'done-precheck';
/** The name before precheck dirs named their owner. */
const LEGACY_PRECHECK_PREFIX = 'done-precheck-';

/** Removes the precheck dirs under tmpRoot whose run is gone (a killed run or a restart): a dir whose name's owner process
 *  is dead, or an unowned (pre-owner or unparsable) dir no process sits in. A live Camp's dir is never touched, at any age. */
export function pruneStalePrecheckDirs(tmpRoot: string): void {
  let names: string[];
  try { names = fs.readdirSync(tmpRoot); } catch { return; }
  let cwds: string[] | null | undefined;
  for (const name of names) {
    const marked = name.startsWith(`${CAMP_TEMP_PREFIX}${PRECHECK_KIND}-`);
    const legacy = name.startsWith(LEGACY_PRECHECK_PREFIX);
    if (!marked && !legacy) continue;
    const dir = path.join(tmpRoot, name);
    try {
      cwds ??= processCwds();
      if (!isOrphan(dir, legacy, cwds)) continue;
      removeTreeSync(dir);
    } catch { /* best effort: the next prune retries */ }
  }
}

/** Output kept from a test run, newest end; the refusal shows far less. */
const RUN_OUTPUT_KEEP_CHARS = 1024 * 1024;

interface DetachedRun { code: number | null; timedOut: boolean; output: string; spawnError: Error | null }

/** Runs a child in its own process group; on timeout, and once it exits, the whole group is killed so no grandchild outlives it. */
function runDetached(file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }): Promise<DetachedRun> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let code: number | null = null;
    let settled = false;
    const keep = (b: Buffer) => { output += b.toString('utf8'); if (output.length > RUN_OUTPUT_KEEP_CHARS * 2) output = output.slice(-RUN_OUTPUT_KEEP_CHARS); };
    let child: ReturnType<typeof spawn>;
    try {
      // Every caller runs the branch's tests, or the target's.
      const run = fenceHost(file, args);
      child = spawn(run.file, run.args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: null, timedOut: false, output: '', spawnError: e instanceof Error ? e : new Error(String(e)) });
      return;
    }
    const killGroup = () => { if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is gone */ } };
    const finish = (spawnError: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup();
      resolve({ code, timedOut, output: output.slice(-RUN_OUTPUT_KEEP_CHARS), spawnError });
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, opts.timeout);
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('error', (e) => finish(e));
    child.on('exit', (c) => { code = c; killGroup(); });
    child.on('close', () => finish(null));
  });
}

export const precheckKey = (j: PrecheckJob): string => `${j.repo}\0${j.branch}\0${j.head}\0${j.targetHead}`;

const gitIn = (cwd: string, args: string[]) =>
  exec('git', ['-C', cwd, '-c', 'commit.gpgsign=false', '-c', 'user.name=Camp precheck', '-c', 'user.email=precheck@camp.invalid', ...args], { cwd, env: gitTextEnv(), timeout: DONE_PRECHECK_GIT_TIMEOUT_MS });

/** Rebases the branch tip onto the target tip inside a detached worktree of its own; the worker's worktree and branch are never touched. */
async function rebaseIn(wt: string, targetHead: string): Promise<RebaseResult | null> {
  const r = await gitIn(wt, ['rebase', targetHead]);
  if (!r.error) return { ok: true };
  const conflicted = await gitIn(wt, ['diff', '--name-only', '--diff-filter=U']);
  const files = conflicted.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!files.length) return null;
  return { ok: false, files, detail: `${r.stdout}${r.stderr}`.trim() };
}

/** Runs test files with node --test in the tree at wt, in a process group killed at the timeout. */
async function runTests(repo: string, wt: string, files: string[], timeoutMs: number): Promise<TestRunResult> {
  const modules = path.join(repo, 'node_modules');
  if (fs.existsSync(modules) && !fs.existsSync(path.join(wt, 'node_modules'))) fs.symlinkSync(modules, path.join(wt, 'node_modules'), 'dir');
  const run = await runDetached(suiteNode(), ['--test', '--test-reporter=tap', ...files], { cwd: wt, env: runEnv(), timeout: timeoutMs });
  if (run.timedOut) return { state: 'unrunnable', why: `timed out after ${timeoutMs / 1000}s` };
  if (run.spawnError) return { state: 'unrunnable', why: `node could not start: ${run.spawnError.message}` };
  if (run.code === 0) return { state: 'pass', output: run.output };
  if (run.code === null) return { state: 'unrunnable', why: 'node was killed by a signal' };
  return { state: 'fail', output: run.output };
}

const gitRepo = (repo: string, args: string[]) =>
  exec('git', ['-C', repo, ...args], { cwd: repo, env: cleanGitEnv(), timeout: DONE_PRECHECK_GIT_TIMEOUT_MS });

/** Runs each static test on its own in the rebased tree; a red one is compared with the same test on the target tip
 *  (checked out at baseWt), so only what the branch introduced refuses it. */
async function runStatic(job: PrecheckJob, wt: string, baseWt: string, files: string[], timeoutMs: number, baseRuns: BaseRuns): Promise<StaticRunResult> {
  const result: StaticRunResult = { ran: files, failed: [], redOnTarget: [], unrunnable: [], unjudged: [] };
  const runs = await Promise.all(files.map(async (file) => ({ file, run: await runTests(job.repo, wt, [file], timeoutMs) })));
  let checkout: Promise<boolean> | null = null;
  const onTarget = async (file: string): Promise<BaseRun> => {
    checkout ??= gitRepo(job.repo, ['worktree', 'add', '--detach', baseWt, job.targetHead]).then((r) => !r.error);
    if (!(await checkout)) return 'unknown';
    if (!fs.existsSync(path.join(baseWt, file))) return 'absent';
    const run = await runTests(job.repo, baseWt, [file], timeoutMs);
    return run.state === 'pass' ? 'green' : run.state === 'fail' ? { output: run.output, tree: baseWt } : 'unknown';
  };
  try {
    for (const { file, run } of runs) {
      if (run.state === 'unrunnable') result.unrunnable.push({ file, why: run.why });
      if (run.state !== 'fail') continue;
      const key = `${job.repo}\0${job.targetHead}\0${file}`;
      let pending = baseRuns.get(key);
      if (!pending) {
        pending = onTarget(file).catch((): BaseRun => 'unknown');
        baseRuns.set(key, pending);
        if (baseRuns.size > DONE_PRECHECK_CACHE_MAX) baseRuns.delete(baseRuns.keys().next().value!);
      }
      const base = await pending;
      const entries = base === 'unknown' ? null : newStaticFailures({ output: run.output, tree: wt }, typeof base === 'string' ? null : base);
      if (!entries) {
        baseRuns.delete(key);
        result.unjudged.push(file);
      } else if (entries.length) result.failed.push({ file, entries, output: run.output });
      else result.redOnTarget.push(file);
    }
  } finally {
    if (checkout && (await checkout)) await removeWorktreeGuarded(baseWt, { reason: 'done precheck base tree', force: 1 }, (a) => gitRepo(job.repo, a)).out;
  }
  return result;
}

/** The whole precheck for one (branch head, target head): rebase in a throwaway worktree, then on the camp lane the changed
 *  tests and, when those pass, the static tests.
 *  Never throws; a setup failure lets the done through. A conflict is left to the merge gate. The worktree, its rebase and
 *  its dir are removed whatever happens; stale ones from a killed run or a restart are pruned first. */
export async function runDonePrecheck(job: PrecheckJob, opts: PrecheckOptions = {}): Promise<PrecheckVerdict> {
  const tmpRoot = opts.tmpRoot ?? os.tmpdir();
  const testTimeoutMs = opts.testTimeoutMs ?? DONE_PRECHECK_TEST_TIMEOUT_MS;
  const input = { lane: job.lane, branch: job.branch, target: job.target, targetHead: job.targetHead, rebase: null as RebaseResult | null, changedTests: [] as string[], testRun: null as TestRunResult | null, staticRun: null as StaticRunResult | null };
  const staticTests = staticTestList(opts.staticTests);
  let missingStatic: string[] = [];
  pruneStalePrecheckDirs(tmpRoot);
  await gitRepo(job.repo, ['worktree', 'prune']);
  let dir: string | null = null;
  let added = false;
  let wt = '';
  try {
    dir = campTempDir(PRECHECK_KIND, tmpRoot);
    wt = path.join(dir, 'wt');
    const add = await gitRepo(job.repo, ['worktree', 'add', '--detach', wt, job.head]);
    added = !add.error;
    if (add.error) return precheckVerdict(input);
    input.rebase = await rebaseIn(wt, job.targetHead);
    if (input.rebase?.ok && job.lane === 'camp') {
      const base = await cardBaseAsync(job.repo, job.target, job.head, async (repo, args) => {
        const r = await gitRepo(repo, args);
        return { status: r.error ? 1 : 0, stdout: r.stdout };
      }, job.targetHead);
      const changed = base ? await changedTests(job.repo, job.head, base) : null;
      // A changed test that is also listed runs as a static one, so what the target already fails is not held against it.
      const own = changed?.files.filter((f) => !staticTests.includes(f)) ?? [];
      if (own.length) {
        input.changedTests = own;
        input.testRun = await runTests(job.repo, wt, own, testTimeoutMs);
      }
      const present = staticTests.filter((f) => fs.existsSync(path.join(wt, f)));
      missingStatic = staticTests.filter((f) => !present.includes(f));
      if (present.length && input.testRun?.state !== 'fail') input.staticRun = await runStatic(job, wt, path.join(dir, 'base'), present, testTimeoutMs, opts.baseRuns ?? new Map());
    }
    const unjudged = input.staticRun?.unjudged ?? [];
    return { ...precheckVerdict(input), ...(missingStatic.length ? { missingStatic } : {}), ...(unjudged.length ? { unjudgedStatic: unjudged } : {}) };
  } catch (e) {
    return { refusal: null, evidence: `precheck skipped: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    if (added) {
      if (input.rebase && !input.rebase.ok) await gitIn(wt, ['rebase', '--abort']);
      await removeWorktreeGuarded(wt, { reason: 'done precheck tree', force: 1 }, (a) => gitRepo(job.repo, a)).out;
    }
    if (dir) try { removeTreeSync(dir); } catch { /* temp dir cleanup is best effort */ }
    if (added) await gitRepo(job.repo, ['worktree', 'prune']);
  }
}

export type DonePrecheckTake = { pending: true } | { pending: false; verdict: PrecheckVerdict };

/** The router's done prechecks, one background run per (branch head, target head). take() answers pending until that
 *  run settles, then the verdict for every done at those heads, without running again. Same shape as DoneTypechecks. */
export class DonePrechecks {
  private readonly runs = new Map<string, { settled: boolean; settledAt: number; verdict: PrecheckVerdict; reported: boolean; done: Promise<void> }>();
  private readonly queued: Array<() => void> = [];
  private running = 0;
  /** The configured static test list, read as each run starts. */
  staticTests: () => unknown = () => undefined;
  private readonly baseRuns: BaseRuns = new Map();

  constructor(
    private readonly run?: (job: PrecheckJob) => Promise<PrecheckVerdict>,
    private readonly maxRunning = DONE_PRECHECK_CONCURRENCY,
    /** Called after each run settles, so the router routes the waiting done at once instead of at its next timer tick. */
    private readonly onSettle: () => void = () => {},
    opts: Pick<PrecheckOptions, 'tmpRoot'> = {}
  ) {
    // A Camp that restarted mid-run left its throwaway dirs; their worktree registrations are pruned at the next run.
    pruneStalePrecheckDirs(opts.tmpRoot ?? os.tmpdir());
  }

  take(job: PrecheckJob): DonePrecheckTake {
    const key = precheckKey(job);
    const entry = this.runs.get(key);
    if (!entry) {
      let markDone: () => void = () => {};
      const fresh = { settled: false, settledAt: 0, verdict: { refusal: null, evidence: null } as PrecheckVerdict, reported: false, done: new Promise<void>((r) => { markDone = r; }) };
      this.runs.set(key, fresh);
      this.evict();
      this.queued.push(() => {
        this.running++;
        let started: Promise<PrecheckVerdict>;
        try { started = this.run ? this.run(job) : runDonePrecheck(job, { staticTests: this.staticTests(), baseRuns: this.baseRuns }); } catch (e) { started = Promise.reject(e); }
        started.then(
          (verdict) => { fresh.verdict = verdict; },
          (e) => { fresh.verdict = { refusal: null, evidence: `precheck skipped: ${e instanceof Error ? e.message : String(e)}` }; }
        ).finally(() => { fresh.settled = true; fresh.settledAt = Date.now(); markDone(); this.running--; this.pump(); try { this.onSettle(); } catch { /* the routing loop retries */ } });
      });
      this.pump();
      return { pending: true };
    }
    return entry.settled ? { pending: false, verdict: entry.verdict } : { pending: true };
  }

  /** When the run for key settled (ms), or undefined while it runs or when it was never taken. */
  settledAt(key: string): number | undefined {
    const entry = this.runs.get(key);
    return entry?.settled ? entry.settledAt : undefined;
  }

  isPending(key: string): boolean {
    const entry = this.runs.get(key);
    return !!entry && !entry.settled;
  }

  /** True the first time a settled key is reported, so a pass is logged once however often the done is routed. */
  firstReport(key: string): boolean {
    const entry = this.runs.get(key);
    if (!entry || entry.reported) return false;
    entry.reported = true;
    return true;
  }

  /** One promise per run not settled yet, queued ones included. */
  inFlight(): Promise<void>[] {
    return [...this.runs.values()].filter((r) => !r.settled).map((r) => r.done);
  }

  private pump(): void {
    while (this.running < this.maxRunning && this.queued.length) this.queued.shift()!();
  }

  private evict(): void {
    for (const [key, entry] of this.runs) {
      if (this.runs.size <= DONE_PRECHECK_CACHE_MAX) return;
      if (entry.settled) this.runs.delete(key);
    }
  }
}
