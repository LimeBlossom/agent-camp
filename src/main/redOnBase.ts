import { execFile, type ExecFileException } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cleanGitEnv, suiteNode } from './suiteNode';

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
  /** Card 2345: short shas of commits on the base that name the card, found when the run was green (the fix may already have landed). */
  landed?: string[];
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

const BASES = ['refs/heads/lime/local', 'refs/heads/main', 'refs/heads/master'];
export const TEST_FILE = /^test\/.+\.test\.(?:cjs|mjs|js)$/;
const TESTS_DIR = 'test/';
const RUN_TIMEOUT_MS = 240 * 1000;
const OUTPUT_TAIL_CHARS = 4000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/** A nested node --test inside a test run would inherit NODE_TEST_CONTEXT and report to the parent instead of exiting nonzero. */
export const runEnv = (): NodeJS.ProcessEnv => { const e = cleanGitEnv(); delete e.NODE_TEST_CONTEXT; return e; };

interface Exec { error: ExecFileException | null; stdout: string; stderr: string }
/** Async on purpose: the run takes seconds, and the caller is Camp's main thread. */
export const exec = (file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeout?: number }) =>
  new Promise<Exec>((resolve) => {
    execFile(file, args, { cwd: opts.cwd, env: opts.env, encoding: 'utf8', timeout: opts.timeout, maxBuffer: MAX_BUFFER_BYTES }, (error, stdout, stderr) => {
      resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
export const git = async (cwd: string, args: string[]) => {
  const r = await exec('git', ['-C', cwd, ...args], { cwd, env: cleanGitEnv() });
  return { ok: r.error === null, stdout: r.stdout };
};

/**
 * Runs the branch's new or changed test files against the merge base's src, whatever the commit layout: a detached
 * worktree at the merge base gets those files from `head`, then node --test runs them. Red (some fail) is the
 * evidence; every test passing means the tests do not catch the bug. Resolves null when the check cannot run (no
 * resolvable base, no test files changed, git failure): an unreadable setup never blocks a worker.
 */
/** The merge base of `head` over BASES (or knownBase) and the test files the branch added or changed since it; null when unreadable or none. */
export async function changedTests(worktree: string, head: string, knownBase?: string): Promise<{ base: string; files: string[] } | null> {
  // knownBase: the target tip before a merge (card 2195), when the merge base is no longer derivable from the target.
  let base: string | undefined = knownBase;
  for (const ref of knownBase ? [] : BASES) {
    const r = await git(worktree, ['merge-base', ref, head]);
    if (r.ok && r.stdout.trim()) { base = r.stdout.trim(); break; }
  }
  if (!base) return null;
  const diff = await git(worktree, ['diff', '--name-only', '--diff-filter=AM', base, head]);
  if (!diff.ok) return null;
  const files = diff.stdout.split('\n').map((l) => l.trim()).filter((f) => TEST_FILE.test(f));
  return files.length ? { base, files } : null;
}

/**
 * Runs `files` with node --test in a temp detached worktree at `at`, after taking those files from `filesFrom` when
 * given. A timeout is red; null when the worktree cannot be set up or node cannot spawn.
 */
async function runDetached(worktree: string, at: string, files: string[], prefix: string, filesFrom?: string): Promise<{ red: boolean; output: string } | null> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const wt = path.join(dir, 'wt');
  try {
    if (!(await git(worktree, ['worktree', 'add', '--detach', wt, at])).ok) return null;
    if (filesFrom && !(await git(wt, ['checkout', filesFrom, '--', ...files])).ok) return null;
    const modules = path.join(worktree, 'node_modules');
    if (fs.existsSync(modules) && !fs.existsSync(path.join(wt, 'node_modules'))) fs.symlinkSync(modules, path.join(wt, 'node_modules'), 'dir');
    const run = await exec(suiteNode(), ['--test', ...files], { cwd: wt, env: runEnv(), timeout: RUN_TIMEOUT_MS });
    // A timeout is red (the run did not pass); a spawn failure (no string-free exit code) means the check cannot run.
    if (run.error && !run.error.killed && typeof run.error.code !== 'number') return null;
    return { red: run.error !== null, output: `${run.stdout}${run.stderr}`.slice(-OUTPUT_TAIL_CHARS) };
  } finally {
    await git(worktree, ['worktree', 'remove', '--force', wt]);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir cleanup is best effort */ }
  }
}

/**
 * Runs the branch's new or changed test files against the merge base's src, whatever the commit layout: a detached
 * worktree at the merge base gets those files from `head`, then node --test runs them. Red (some fail) is the
 * evidence; every test passing means the tests do not catch the bug. Resolves null when the check cannot run (no
 * resolvable base, no test files changed, git failure): an unreadable setup never blocks a worker.
 */
export async function redOnBase(worktree: string, head: string, knownBase?: string, cardId?: string): Promise<RedOnBaseResult | null> {
  const changedSet = await changedTests(worktree, head, knownBase);
  if (!changedSet) return null;
  const { base, files } = changedSet;
  // Every changed path, deletions included: one src path anywhere makes the diff a src change.
  const changed = await git(worktree, ['diff', '--name-only', base, head]);
  if (!changed.ok) return null;
  const testsOnly = changed.stdout.split('\n').map((l) => l.trim()).filter(Boolean).every((f) => f.startsWith(TESTS_DIR));
  const run = await runDetached(worktree, base, files, 'red-on-base-', head);
  if (!run) return null;
  const landed = !run.red && cardId ? await landedOnBase(worktree, cardId) : [];
  return { red: run.red, testsOnly, files, output: run.output, ...(landed.length ? { landed } : {}) };
}

/**
 * Card loojw1: runs the branch's new or changed test files at the committed `head` itself (a detached worktree, so
 * uncommitted worktree edits do not count). Green means the head already holds the fix. Null when the check cannot run.
 */
export async function redAtHead(worktree: string, head: string, knownBase?: string): Promise<{ red: boolean; files: string[]; output: string } | null> {
  const changedSet = await changedTests(worktree, head, knownBase);
  if (!changedSet) return null;
  const run = await runDetached(worktree, head, changedSet.files, 'red-at-head-');
  return run && { red: run.red, files: changedSet.files, output: run.output };
}
