import { execFile, type ExecFileException } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { removeTreeSync } from './removeTree';
import { campTempDir } from './campTempDir';
import { cardBaseAsync } from './cardRange';
import { cleanGitEnv, suiteNode } from './suiteNode';
import { removeWorktreeGuarded } from './worktreeGuard';
import { fenceHost } from './hostFence';

/** What the base run of a branch's new or changed tests showed. */
export interface RedOnBaseResult {
  /** True when at least one test failed (or the run could not pass) against the merge base's src: the tests-first evidence. */
  red: boolean;
  /** True when every changed path sits under test/: the diff touches no src (card 2060). */
  testsOnly: boolean;
  /** The test files that were run. */
  files: string[];
  /** The tail of the run output, for the refusal. */
  output: string;
  /** Card 2217, test-fix checks only: true when a changed or deleted test, run as it is on the base, fails there. */
  oldRed?: boolean;
  /** Card 2217, test-fix checks only: the base's test files the branch changed or deleted. */
  oldFiles?: string[];
  /** Card 2345: short shas of commits on the base that name the card, found when the run was green (the fix may already have landed). */
  landed?: string[];
  /** Card 912: set when the base run was red but the same tests already pass at head (the fix sits in the declared head); redCommit is the nearest branch ancestor where they fail, null when none. */
  greenAtHead?: { redCommit: string | null };
}

/** Most recent base commits scanned for the card id. */
const LANDED_SCAN_LIMIT = 200;
const SHORT_SHA_CHARS = 9;

/** The card's number: the part of `task-<stamp>-<n>` after the last dash. */
export const cardNumber = (cardId: string): string => cardId.slice(cardId.lastIndexOf('-') + 1);

/** Card 2345: short shas of base commits whose message names the card (its full id, or "card <n>"), newest first. Empty when none or git fails. */
export async function landedOnBase(cwd: string, cardId: string): Promise<string[]> {
  const n = cardNumber(cardId);
  if (!/^[A-Za-z0-9]+$/.test(n)) return [];
  for (const ref of BASES) {
    if (!(await git(cwd, ['rev-parse', '--verify', '--quiet', ref])).ok) continue;
    const r = await git(cwd, ['log', ref, `-${LANDED_SCAN_LIMIT}`, '-i', '-E', `--grep=${cardId}|card ${n}([^A-Za-z0-9]|$)`, `--format=%h`, `--abbrev=${SHORT_SHA_CHARS}`]);
    return r.ok ? r.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : [];
  }
  return [];
}

/** Card logpoz: true when a commit message names the card (its full id, or "card <n>"), the same rule landedOnBase greps by. */
export function messageNamesCard(message: string, cardId: string): boolean {
  const n = cardNumber(cardId);
  if (!/^[A-Za-z0-9]+$/.test(n)) return false;
  return message.toLowerCase().includes(cardId.toLowerCase()) || new RegExp(`card ${n}([^A-Za-z0-9]|$)`, 'i').test(message);
}

/** The card's typed wait while its testsReady runs against the merge base (card 2504); computeWaitingOn reads it. */
export function baseCheckWait(by: string, since: string): { by: string; since: string } {
  return { by, since };
}

/** The one mail a worker gets when its testsReady is accepted: nothing else reaches it for the card until the checkpoint. */
export function baseCheckNotice(cardId: string): string {
  return `Your testsReady on ${cardId} is accepted. The harness is running the new tests against the merge base; when that settles, a fresh session starts you on the implementation (or the harness mails you why none is needed). End your turn now and do not start implementing in this session.`;
}

/** Card 2217: a test-fix check also runs the base's own versions of the tests the branch changed or deleted.
 *  deriveTestFix (card task-20261228191334-819): do the same, unasked, for a tests-only diff that changes or deletes an existing test. */
export interface RedOnBaseOptions { testFix?: boolean; deriveTestFix?: boolean }

/** The kind a testsReady declares when the red was a broken test and the product code is correct. */
export const TEST_FIX_KIND = 'test-fix';

const BASES = ['refs/heads/lime/local', 'refs/heads/main', 'refs/heads/master'];
export const TEST_FILE = /^test\/.+\.test\.(?:cjs|mjs|js)$/;
const TESTS_DIR = 'test/';
const RUN_TIMEOUT_MS = 240 * 1000;
const OUTPUT_TAIL_CHARS = 4000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/** A nested node --test inside a test run would inherit NODE_TEST_CONTEXT and report to the parent instead of exiting nonzero. */
// FORCE_COLOR (set in every agent shell) would put escape codes in the TAP that is matched and mailed.
export const runEnv = (): NodeJS.ProcessEnv => { const e = cleanGitEnv(); delete e.NODE_TEST_CONTEXT; delete e.FORCE_COLOR; return e; };

interface Exec { error: ExecFileException | null; stdout: string; stderr: string }
/** Async on purpose: the run takes seconds, and the caller is Camp's main thread. */
export const exec = (file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeout?: number }) =>
  new Promise<Exec>((resolve) => {
    execFile(file, args, { cwd: opts.cwd, env: opts.env, encoding: 'utf8', timeout: opts.timeout, maxBuffer: MAX_BUFFER_BYTES }, (error, stdout, stderr) => {
      resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
/** A worker's test files with node --test, behind the host fence: they are not reviewed yet. */
const testRun = (cwd: string, files: string[]) => {
  const run = fenceHost(suiteNode(), ['--test', ...files]);
  return exec(run.file, run.args, { cwd, env: runEnv(), timeout: RUN_TIMEOUT_MS });
};

export const git = async (cwd: string, args: string[]) => {
  const r = await exec('git', ['-C', cwd, ...args], { cwd, env: cleanGitEnv() });
  return { ok: r.error === null, stdout: r.stdout };
};

const unrunnable = (run: Exec) => run.error !== null && !run.error.killed && typeof run.error.code !== 'number';

/** One node --test run of `files` in `cwd`: 'fail' (a test failed or the run timed out), 'pass', or null when it could not start. */
async function runTests(cwd: string, files: string[]): Promise<'pass' | 'fail' | null> {
  const run = await testRun(cwd, files);
  if (unrunnable(run)) return null;
  return run.error === null ? 'pass' : 'fail';
}

/**
 * Runs the branch's new or changed test files against the merge base's src, whatever the commit layout: a detached
 * worktree at the merge base gets those files from `head`, then node --test runs them. Red (some fail) is the
 * evidence; every test passing means the tests do not catch the bug. Resolves null when the check cannot run (no
 * resolvable base, no test files changed, git failure): an unreadable setup never blocks a worker.
 */
/** The merge base of `head` over BASES (or knownBase) and the test files the branch added or changed since it; null when unreadable or none. */
export async function changedTests(worktree: string, head: string, knownBase?: string, allowNone = false): Promise<{ base: string; files: string[] } | null> {
  // knownBase: the target tip before a merge (card 2195), when the merge base is no longer derivable from the target.
  let base: string | null | undefined = knownBase;
  for (const ref of knownBase ? [] : BASES) {
    base = await cardBaseAsync(worktree, ref, head, async (cwd, args) => {
      const r = await git(cwd, args);
      return { status: r.ok ? 0 : 1, stdout: r.stdout };
    });
    if (base) break;
  }
  if (!base) return null;
  const diff = await git(worktree, ['diff', '--name-only', '--no-renames', '--diff-filter=AM', base, head]);
  if (!diff.ok) return null;
  const files = diff.stdout.split('\n').map((l) => l.trim()).filter((f) => TEST_FILE.test(f));
  // allowNone (card 2217 test-fix): a diff that only deletes the stale test still has old tests to run on the base.
  return files.length || allowNone ? { base, files } : null;
}

/**
 * Runs `files` with node --test in a temp detached worktree at `at`, after taking those files from `filesFrom` when
 * given. A timeout is red; null when the worktree cannot be set up or node cannot spawn. Card 2217: `oldFiles`, when
 * given, run first, before `filesFrom`'s files land, so they run as they are at `at`; oldRed says whether they failed.
 */
async function runDetached(worktree: string, at: string, files: string[], kind: string, filesFrom?: string, oldFiles?: string[]): Promise<{ red: boolean; output: string; oldRed?: boolean } | null> {
  const dir = campTempDir(kind);
  const wt = path.join(dir, 'wt');
  try {
    if (!(await git(worktree, ['worktree', 'add', '--detach', wt, at])).ok) return null;
    const modules = path.join(worktree, 'node_modules');
    if (fs.existsSync(modules) && !fs.existsSync(path.join(wt, 'node_modules'))) fs.symlinkSync(modules, path.join(wt, 'node_modules'), 'dir');
    let oldRed: boolean | undefined;
    if (oldFiles) {
      // Before the branch's files land: the worktree still holds the base's versions of the old tests.
      const oldRun = oldFiles.length ? await runTests(wt, oldFiles) : 'pass';
      if (oldRun === null) return null;
      oldRed = oldRun === 'fail';
    }
    // No new or changed tests (a test-fix diff that only deletes the stale test): nothing to run, so not red.
    if (!files.length) return { red: false, output: '', ...(oldRed === undefined ? {} : { oldRed }) };
    if (filesFrom && !(await git(wt, ['checkout', filesFrom, '--', ...files])).ok) return null;
    const run = await testRun(wt, files);
    // A timeout is red (the run did not pass); a spawn failure (no string-free exit code) means the check cannot run.
    if (unrunnable(run)) return null;
    return { red: run.error !== null, output: `${run.stdout}${run.stderr}`.slice(-OUTPUT_TAIL_CHARS), ...(oldRed === undefined ? {} : { oldRed }) };
  } finally {
    await removeWorktreeGuarded(wt, { reason: 'red-on-base scratch tree', force: 1 }, (a) => git(worktree, a)).out;
    try { removeTreeSync(dir); } catch { /* temp dir cleanup is best effort */ }
  }
}

/**
 * Runs the branch's new or changed test files against the merge base's src, whatever the commit layout: a detached
 * worktree at the merge base gets those files from `head`, then node --test runs them. Red (some fail) is the
 * evidence; every test passing means the tests do not catch the bug. Resolves null when the check cannot run (no
 * resolvable base, no test files changed, git failure): an unreadable setup never blocks a worker.
 */
export async function redOnBase(worktree: string, head: string, knownBase?: string, cardId?: string, runAt?: string, opts: RedOnBaseOptions = {}): Promise<RedOnBaseResult | null> {
  const changedSet = await changedTests(worktree, head, knownBase, opts.testFix === true || opts.deriveTestFix === true);
  if (!changedSet) return null;
  const { base, files } = changedSet;
  // Every changed path, deletions included: one src path anywhere makes the diff a src change.
  const changed = await git(worktree, ['diff', '--name-only', base, head]);
  if (!changed.ok) return null;
  const testsOnly = changed.stdout.split('\n').map((l) => l.trim()).filter(Boolean).every((f) => f.startsWith(TESTS_DIR));
  let oldFiles: string[] | undefined;
  if (opts.testFix || (opts.deriveTestFix && testsOnly)) {
    // Card 2217: the base's test files the branch changed or deleted, run as they are on the base.
    const before = await git(worktree, ['diff', '--name-only', '--no-renames', '--diff-filter=MD', base, head]);
    if (!before.ok) return null;
    oldFiles = before.stdout.split('\n').map((l) => l.trim()).filter((f) => TEST_FILE.test(f));
    if (!files.length && !oldFiles.length) return null;
  }
  // Nothing was asked for: with no new or changed test to run, only a delete-only tests diff goes on.
  if (!opts.testFix && !files.length && !oldFiles?.length) return null;
  // runAt: the test files are the ones knownBase..head changed, but they run against this tip (a Small close runs a card's own tests against the pre-merge tip).
  const run = await runDetached(worktree, runAt ?? base, files, 'red-on-base', head, oldFiles);
  if (!run) return null;
  // A derived check of a delete-only diff whose old test passes confirms nothing and ran nothing else: unrunnable, as before.
  if (!opts.testFix && !files.length && !run.oldRed) return null;
  const landed = !run.red && cardId ? await landedOnBase(worktree, cardId) : [];
  const old = oldFiles ? { oldRed: run.oldRed === true, oldFiles } : {};
  const greenAtHead = run.red && !testsOnly && !opts.testFix && !runAt ? await greenAtHeadOf(worktree, base, head, files) : null;
  return { red: run.red, testsOnly, files, output: run.output, ...(landed.length ? { landed } : {}), ...old, ...(greenAtHead ? { greenAtHead } : {}) };
}

/** Card 912: ancestors of head scanned for the red tests-first commit. */
const RED_SCAN_LIMIT = 8;

/** Null when the tests fail at head (a proper tests-first head) or the check cannot run; else the nearest ancestor on the branch where they fail. */
async function greenAtHeadOf(worktree: string, base: string, head: string, files: string[]): Promise<{ redCommit: string | null } | null> {
  const atHead = await runDetached(worktree, head, files, 'red-at-head');
  if (!atHead || atHead.red) return null;
  const log = await git(worktree, ['rev-list', `-${RED_SCAN_LIMIT}`, `${head}^`, `^${base}`]);
  if (!log.ok) return { redCommit: null };
  for (const c of log.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const r = await runDetached(worktree, c, files, 'red-scan', head);
    if (r?.red) return { redCommit: c };
  }
  return { redCommit: null };
}

/**
 * Card loojw1: runs the branch's new or changed test files at the committed `head` itself (a detached worktree, so
 * uncommitted worktree edits do not count). Green means the head already holds the fix. Null when the check cannot run.
 */
export async function redAtHead(worktree: string, head: string, knownBase?: string): Promise<{ red: boolean; files: string[]; output: string } | null> {
  const changedSet = await changedTests(worktree, head, knownBase);
  if (!changedSet) return null;
  const run = await runDetached(worktree, head, changedSet.files, 'red-at-head');
  return run && { red: run.red, files: changedSet.files, output: run.output };
}

/** Card 2217: the base check for one testsReady; a test-fix testsReady, or one with no kind on a tests-only diff, also runs the old tests on the base. `run` is the caller's redOnBase binding, so a stubbed module export still reaches it. */
export function redOnBaseFor(ready: { worktree: string; head: string; kind?: unknown }, cardId?: string, run: typeof redOnBase = redOnBase): Promise<RedOnBaseResult | null> {
  return run(ready.worktree, ready.head, undefined, cardId, undefined, { testFix: ready.kind === TEST_FIX_KIND, deriveTestFix: ready.kind === undefined });
}
