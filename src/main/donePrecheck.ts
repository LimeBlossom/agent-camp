import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { changedTests, exec, runEnv } from './redOnBase';
import { cleanGitEnv, gitTextEnv, suiteNode } from './suiteNode';
import {
  DONE_PRECHECK_CACHE_MAX, DONE_PRECHECK_CONCURRENCY, DONE_PRECHECK_GIT_TIMEOUT_MS, DONE_PRECHECK_TEST_TIMEOUT_MS,
  precheckVerdict, type PrecheckLane, type PrecheckVerdict, type RebaseResult, type TestRunResult
} from './donePrecheckVerdict';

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

/** Runs the changed test files with node --test in the rebased tree. */
async function runTests(repo: string, wt: string, files: string[]): Promise<TestRunResult> {
  const modules = path.join(repo, 'node_modules');
  if (fs.existsSync(modules) && !fs.existsSync(path.join(wt, 'node_modules'))) fs.symlinkSync(modules, path.join(wt, 'node_modules'), 'dir');
  const run = await exec(suiteNode(), ['--test', '--test-reporter=tap', ...files], { cwd: wt, env: runEnv(), timeout: DONE_PRECHECK_TEST_TIMEOUT_MS });
  const output = `${run.stdout}${run.stderr}`;
  if (!run.error) return { state: 'pass', output };
  if (run.error.killed) return { state: 'unrunnable', why: `timed out after ${DONE_PRECHECK_TEST_TIMEOUT_MS / 1000}s` };
  if (typeof run.error.code !== 'number') return { state: 'unrunnable', why: `node could not start: ${run.error.message}` };
  return { state: 'fail', output };
}

/** The whole precheck for one (branch head, target head): rebase in a throwaway worktree, then the changed tests on the camp lane. Never throws; a setup failure lets the done through. */
export async function runDonePrecheck(job: PrecheckJob): Promise<PrecheckVerdict> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'done-precheck-'));
  const wt = path.join(dir, 'wt');
  const input = { lane: job.lane, branch: job.branch, target: job.target, targetHead: job.targetHead, rebase: null as RebaseResult | null, changedTests: [] as string[], testRun: null as TestRunResult | null };
  try {
    const add = await exec('git', ['-C', job.repo, 'worktree', 'add', '--detach', wt, job.head], { cwd: job.repo, env: cleanGitEnv(), timeout: DONE_PRECHECK_GIT_TIMEOUT_MS });
    if (add.error) return precheckVerdict(input);
    input.rebase = await rebaseIn(wt, job.targetHead);
    if (input.rebase?.ok && job.lane === 'camp') {
      const base = await exec('git', ['-C', job.repo, 'merge-base', job.targetHead, job.head], { cwd: job.repo, env: cleanGitEnv(), timeout: DONE_PRECHECK_GIT_TIMEOUT_MS });
      const changed = base.error ? null : await changedTests(job.repo, job.head, base.stdout.trim());
      if (changed) {
        input.changedTests = changed.files;
        input.testRun = await runTests(job.repo, wt, changed.files);
      }
    }
    return precheckVerdict(input);
  } catch (e) {
    return { refusal: null, evidence: `precheck skipped: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    await exec('git', ['-C', job.repo, 'worktree', 'remove', '--force', wt], { cwd: job.repo, env: cleanGitEnv(), timeout: DONE_PRECHECK_GIT_TIMEOUT_MS });
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir cleanup is best effort */ }
  }
}

export type DonePrecheckTake = { pending: true } | { pending: false; verdict: PrecheckVerdict };

/** The router's done prechecks, one background run per (branch head, target head). take() answers pending until that
 *  run settles, then the verdict for every done at those heads, without running again. Same shape as DoneTypechecks. */
export class DonePrechecks {
  private readonly runs = new Map<string, { settled: boolean; verdict: PrecheckVerdict; reported: boolean; done: Promise<void> }>();
  private readonly queued: Array<() => void> = [];
  private running = 0;

  constructor(
    private readonly run: (job: PrecheckJob) => Promise<PrecheckVerdict> = runDonePrecheck,
    private readonly maxRunning = DONE_PRECHECK_CONCURRENCY,
    /** Called after each run settles, so the router routes the waiting done at once instead of at its next timer tick. */
    private readonly onSettle: () => void = () => {}
  ) {}

  take(job: PrecheckJob): DonePrecheckTake {
    const key = precheckKey(job);
    const entry = this.runs.get(key);
    if (!entry) {
      let markDone: () => void = () => {};
      const fresh = { settled: false, verdict: { refusal: null, evidence: null } as PrecheckVerdict, reported: false, done: new Promise<void>((r) => { markDone = r; }) };
      this.runs.set(key, fresh);
      this.evict();
      this.queued.push(() => {
        this.running++;
        let started: Promise<PrecheckVerdict>;
        try { started = this.run(job); } catch (e) { started = Promise.reject(e); }
        started.then(
          (verdict) => { fresh.verdict = verdict; },
          (e) => { fresh.verdict = { refusal: null, evidence: `precheck skipped: ${e instanceof Error ? e.message : String(e)}` }; }
        ).finally(() => { fresh.settled = true; markDone(); this.running--; this.pump(); try { this.onSettle(); } catch { /* the routing loop retries */ } });
      });
      this.pump();
      return { pending: true };
    }
    return entry.settled ? { pending: false, verdict: entry.verdict } : { pending: true };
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
