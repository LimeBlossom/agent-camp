import { spawn, spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { MergeEvalHost } from './mergeEvalHost';
import { BROKER_CLAIM_WAIT_MS, brokerQueueWait } from './brokerQueueWait';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inBuildPriority } from './agentScope';
import { fenceHost } from './hostFence';
import { campTempDir } from './campTempDir';
import { removeTreeSync } from './removeTree';
import { cardBase, cardRevs } from './cardRange';
import { openSuiteTmp, leakDetail, realLeakNote } from './suiteTmp';
import { cleanGitEnv, gitTextEnv, STRIPPED_GIT_ENV_VARS, suiteNode } from './suiteNode';
import { acquireWorktreeDepsSync, type DepUnlink } from './worktreeDeps';
import { execGit } from './asyncGitReads';
import { MOUNT_LIMIT_PREFIX } from './unityAssetMounts';
import { ASSET_OVERLAY_PREFIX } from './unityPrivateAssets';
import { fetchTip } from './gitFetchTip';
import { suiteIncompleteReason, TODO_DIRECTIVE } from './suiteCompletion';
import { liveTimings } from './timings';
import { classifyTypecheck, noVerdict, type TypecheckOutcome } from './typecheckOutcome';

export interface PreflightOptions {
  repo: string;
  /** The worker's worktree; omit it for a branch with none (preflight then makes and removes its own). */
  worktree?: string;
  branch: string;
  target: string;
  /** Shell command run in the worktree; exit 0 passes. */
  testCommand?: string;
  /** Accept a merge with no test run (the check reports skip instead of fail). */
  skipTests?: boolean;
  testTimeoutSec?: number;
  /** Run the standard Node suite (`node --test test/*.test.cjs`) in the worktree, detached with stdin
   *  closed and the timeout enforced on the whole process group; the full TAP goes to a file and the
   *  check reports totals, failed test names with a concise error, and that path. testCommand wins. */
  nodeSuite?: boolean;
  /** Called once per failing file a green rerun excused, so the caller can log it. */
  onSuiteFlake?: (flake: { file: string; test: string }) => void;
  /** Run only these test files with the node suite, instead of every test/*.test.cjs: paths relative to the worktree,
   *  each an existing test/*.test.cjs file. Implies nodeSuite. A name that is not such a file fails the check and nothing runs. */
  nodeSuiteFiles?: string[];
  /** Hive root for queuing Unity broker preflight runs (release-compile check). */
  hiveRoot?: string;
  /** Poll interval in ms when waiting for a Unity broker preflight result. */
  releaseCompilePollMs?: number;
  /** Timeout in seconds for the Unity broker release-compile run. */
  releaseCompileTimeoutSec?: number;
  /** Kills the typecheck after this long; the live timings.typecheckTimeoutMs when absent. The preflight child cannot read
   *  Camp's config, so mergePreflightAsync fills it in before the options cross to it. */
  typecheckTimeoutMs?: number;
}

export interface PreflightCheck {
  /** clean-tree is the target repo; worktree is the worker's tree (broken, edited or untracked). */
  name: 'clean-tree' | 'worktree' | 'worktree-tip' | 'fast-forward' | 'tests' | 'typecheck' | 'release-compile' | 'no-stray-files' | 'trailers' | 'test-env';
  /** no-verdict (typecheck only): the run was killed or never started, so it neither passes nor blames the branch. */
  status: 'pass' | 'fail' | 'skip' | 'no-verdict';
  detail: string;
  /** worktree only: git status itself fails there, as opposed to edits or untracked files. */
  broken?: boolean;
}

export interface PreflightResult {
  /** True only on a pass: a no-verdict never lands anything. */
  ok: boolean;
  verdict: 'pass' | 'fail' | 'no-verdict';
  checks: PreflightCheck[];
  error?: string;
  /** The fetched sha of the branch; absent when the fetch failed. */
  tip?: string;
}

/** The result of a set of checks: any failure fails it, else any check with no verdict leaves it with none. */
function resultOf(checks: PreflightCheck[]): PreflightResult {
  const has = (status: PreflightCheck['status']): boolean => checks.some((c) => c.status === status);
  const verdict = has('fail') ? 'fail' : has('no-verdict') ? 'no-verdict' : 'pass';
  return { ok: verdict === 'pass', verdict, checks };
}

export const DEFAULT_TEST_TIMEOUT_SEC = 900;
export const DEFAULT_RELEASE_COMPILE_TIMEOUT_SEC = 600;
const RELEASE_COMPILE_POLL_MS = 250;
const RELEASE_COMPILE_SCRIPT = path.join('scripts', 'check-release-compile.sh');
const OUTPUT_TAIL_CHARS = 1500;

/** Added files that are scratch output rather than source: editor and merge leftovers,
 *  logs, temp files, build and dependency folders, commit-message scratch. */
export const STRAY_PATH = /(?:^|\/)(?:node_modules|dist|out|tmp|\.tmp|coverage)\/|\.(?:orig|rej|bak|swp|tmp|log)$|(?:^|\/)(?:\.DS_Store|Thumbs\.db|COMMIT_MSG\w*|MSG|core(?:\.\d+)?)$/;

export function strayPaths(paths: readonly string[]): string[] {
  return paths.filter((p) => STRAY_PATH.test(p));
}

/** A Co-Authored-By trailer that names Claude or Anthropic: Lime's rule is no AI co-author in any repo. */
const AI_CO_AUTHOR = /^\s*co-authored-by:.*\b(?:claude|anthropic)\b/i;

/** The AI co-author trailer lines in one commit message, trimmed. */
export function aiCoAuthorTrailers(message: string): string[] {
  return message.split('\n').filter((l) => AI_CO_AUTHOR.test(l)).map((l) => l.trim());
}

/** The message with its AI co-author lines dropped (the gate's own rule), and blank lines left at either end; a message without one is returned as it was. */
export function stripAiCoAuthor(message: string): string {
  if (!aiCoAuthorTrailers(message).length) return message;
  return message.split('\n').filter((l) => !AI_CO_AUTHOR.test(l)).join('\n').trim();
}

export type GitRun = (cwd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };

/** Commits in `range` whose message carries an AI co-author trailer; null when git cannot list them. */
export function aiTrailerCommits(repo: string, range: string, run: GitRun): Array<{ sha: string; trailers: string[] }> | null {
  const listed = listAiTrailerCommits(repo, range, run);
  return 'error' in listed ? null : listed.hits;
}

/** As aiTrailerCommits, but a failed listing names git's exit code and stderr. */
export function listAiTrailerCommits(repo: string, range: string | readonly string[], run: GitRun): { hits: Array<{ sha: string; trailers: string[] }> } | { error: string } {
  const revs = [range].flat();
  const log = run(repo, ['log', '--format=%H%x1f%B%x1e', ...revs]);
  if (log.status !== 0) return { error: `git log ${revs.join(' ')} exit ${log.status}: ${(log.stderr || log.stdout).trim() || 'no output'}` };
  const hits: Array<{ sha: string; trailers: string[] }> = [];
  for (const rec of log.stdout.split('\x1e')) {
    const sep = rec.indexOf('\x1f');
    if (sep < 0) continue;
    const trailers = aiCoAuthorTrailers(rec.slice(sep + 1));
    if (trailers.length) hits.push({ sha: rec.slice(0, sep).trim(), trailers });
  }
  return { hits };
}

const MAX_FAILURES_LISTED = 5;
const ERROR_CHARS = 160;

/** Totals and failed tests from node's TAP output: `# tests/pass/fail` lines, top-level `not ok`
 *  lines, and the first line of each failure's `error:` block. */
export function summarizeTap(tap: string): { tests?: number; pass?: number; fail?: number; ok: number; failed: string[]; failedFiles: string[]; unlocated: number } {
  const num = (k: string) => { const m = new RegExp(`^# ${k} (\\d+)`, 'm').exec(tap); return m ? Number(m[1]) : undefined; };
  const rows = tap.split('\n');
  const kept: Array<{ line: number; text: string }> = [];
  // Failed entries wait here until a line at a shallower indent shows whether a parent aggregates them. A null
  // text marks a pure aggregate (only "N subtests failed"): it hides nothing but tells its ancestors they are aggregates too.
  let pending: Array<{ indent: number; line: number; text: string | null }> = [];
  let ok = 0;
  const failedFiles = new Set<string>();
  let unlocated = 0;
  for (let i = 0; i < rows.length; i++) {
    const m = /^(\s*)(not )?ok (\d+) - (.*)$/.exec(rows[i]);
    if (!m) continue;
    const indent = m[1].length;
    const children = pending.filter((p) => p.indent > indent);
    pending = pending.filter((p) => p.indent <= indent);
    for (const c of children) if (c.text !== null) kept.push({ line: c.line, text: c.text });
    // A todo test that fails is node's expected failure, not a failed test; its children still count.
    if (!m[2] || TODO_DIRECTIVE.test(m[4])) { if (indent === 0) ok++; continue; }
    let err = '';
    let failureType = '';
    let location = '';
    for (let j = i + 1; j < rows.length && !/^\s*(not )?ok \d+ |^\s*# /.test(rows[j]); j++) {
      const loc = /^\s+location: '(.*):\d+:\d+'\s*$/.exec(rows[j]);
      if (loc && !location) location = loc[1];
      const f = /^\s+failureType: '?([A-Za-z]+)'?/.exec(rows[j]);
      if (f) failureType = f[1];
      const e = /^\s+error: (.*)$/.exec(rows[j]);
      if (e && !err) err = /^\|-?$/.test(e[1].trim()) ? (rows[j + 1] ?? '').trim() : e[1].trim().replace(/^'|'$/g, '');
    }
    // A parent that only reports "N subtests failed" is the aggregate of its children at any depth; a parent with its own
    // failure (a hook, a thrown error) is a distinct failure and stays listed.
    if (location) failedFiles.add(location); else unlocated++;
    const aggregate = children.length > 0 && (failureType === 'subtestsFailed' || /^\d+ subtests? failed$/.test(err));
    pending.push({ indent, line: i, text: aggregate ? null : `not ok ${m[3]} - ${m[4]}${err ? `: ${err.slice(0, ERROR_CHARS)}` : ''}` });
  }
  for (const p of pending) if (p.text !== null) kept.push({ line: p.line, text: p.text });
  kept.sort((x, y) => x.line - y.line);
  return { tests: num('tests'), pass: num('pass'), fail: num('fail'), ok, failed: kept.map((k) => k.text), failedFiles: [...failedFiles], unlocated };
}

export const NODE_SUITE_MAX_TIMEOUT_SEC = 3600;
const TAP_READ_CAP = 32 * 1024 * 1024;
/** The longest delay a Node timer holds; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A finite positive timeout, else the default; never above the cap. */
export function boundedSuiteTimeoutSec(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, NODE_SUITE_MAX_TIMEOUT_SEC) : DEFAULT_TEST_TIMEOUT_SEC;
}

const failCheck = (detail: string): PreflightCheck => ({ name: 'tests', status: 'fail', detail });

/** The TAP, or its last TAP_READ_CAP bytes when larger (totals print last). */
function readTap(file: string): string {
  const size = fs.statSync(file).size;
  if (size <= TAP_READ_CAP) return fs.readFileSync(file, 'utf8');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(TAP_READ_CAP);
    fs.readSync(fd, buf, 0, TAP_READ_CAP, size - TAP_READ_CAP);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}

/** Runs one command inside the live supervisor process: the node suite and a testCommand both go through it. The caller starts it with setsid, so its process group holds only this run
 *  (led by the supervisor, or by the fence's bwrap when that is the fallback). It stays alive until it has killed
 *  that group, and signals it as "my own group", never by a numeric id. It enforces the timeout itself and
 *  records the outcome in a status file the caller reads. */
const SUPERVISOR_SOURCE = `'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const [, , timeoutMs, cwd, outFile, statusFile, file, ...args] = process.argv;
const out = fs.openSync(outFile, 'wx', 0o600);
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
delete env.ELECTRON_RUN_AS_NODE;
for (const k of ${JSON.stringify(STRIPPED_GIT_ENV_VARS)}) delete env[k];
let timedOut = false;
// Containment if this supervisor is killed without cleaning up: a watchdog in the same group holds the read end of
// a pipe whose write end only this process has. EOF means we are gone; it then signals the group. The watchdog is a
// live member of the group and signals its own (pid 0): the leader is this process, or the fence's bwrap above it.
const dog = spawn(process.execPath, ['-e', "process.stdin.resume(); process.stdin.on('end', () => { try { process.kill(0, 'SIGKILL'); } catch {} process.exit(0); });"], { stdio: ['pipe', 'ignore', 'ignore'] });
dog.unref(); dog.stdin.unref();
dog.on('error', () => {});
const child = spawn(file, args, { cwd, env, stdio: ['ignore', out, out] });
const finish = (status, signal) => {
  try { fs.writeFileSync(statusFile, JSON.stringify({ status, signal, timedOut }), { mode: 0o600 }); } catch {}
  // Last act: kill everything left in this process group, then the supervisor itself.
  try { process.kill(0, 'SIGKILL'); } catch {}
  process.exit(0);
};
const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, Number(timeoutMs));
child.on('close', (status, signal) => { clearTimeout(timer); finish(status, signal); });
child.on('error', (e) => { clearTimeout(timer); try { fs.writeFileSync(statusFile, JSON.stringify({ error: e.message })); } catch {} process.exit(0); });
process.on('SIGTERM', () => { timedOut = true; try { child.kill('SIGKILL'); } catch {} });
`;

/** Every suite run's private folder (TAP, supervisor, per-run TMPDIR) lives under one entry of the temp root, so the
 *  root does not grow a folder per run; runs older than a day are pruned when the next one starts. */
const PREFLIGHT_RUNS_DIR = 'camp-preflight';
const PREFLIGHT_RUN_KEEP_MS = 24 * 60 * 60 * 1000;
function makeRunDir(): string {
  const root = path.join(os.tmpdir(), PREFLIGHT_RUNS_DIR);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const cutoff = Date.now() - PREFLIGHT_RUN_KEEP_MS;
  for (const name of fs.readdirSync(root)) {
    try { if (fs.statSync(path.join(root, name)).mtimeMs < cutoff) removeTreeSync(path.join(root, name)); } catch { /* another run owns it */ }
  }
  return fs.mkdtempSync(path.join(root, 'run-'));
}

const isRegularFile = (p: string): boolean => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/** The named test files of a scoped run, as paths relative to the worktree. A name counts only when it is a file under
 *  test/ ending in .test.cjs (no escape from the worktree); every other name comes back in `unknown`, not dropped. */
export function selectSuiteFiles(worktree: string, selected: readonly string[]): { files: string[]; unknown: string[] } {
  const files: string[] = [];
  const unknown: string[] = [];
  for (const entry of selected) {
    const rel = path.posix.normalize(String(entry).replace(/\\/g, '/'));
    if (rel.startsWith('test/') && rel.endsWith('.test.cjs') && isRegularFile(path.join(worktree, rel))) {
      if (!files.includes(rel)) files.push(rel);
    } else {
      unknown.push(String(entry));
    }
  }
  return { files, unknown };
}

interface SupervisedRun {
  /** The supervisor script and its arguments, to be run by a node binary. */
  argv: [script: string, ...rest: string[]];
  statusFile: string;
}

/** Writes the supervisor into the run's private folder, to run `command` with its output going to `outFile`. */
function supervised(own: string, cwd: string, timeoutSec: number, outFile: string, command: readonly string[]): SupervisedRun {
  const script = path.join(own, 'supervisor.cjs');
  const statusFile = path.join(own, 'status.json');
  fs.writeFileSync(script, SUPERVISOR_SOURCE, { mode: 0o600 });
  return { argv: [script, String(Math.min(timeoutSec * 1000, MAX_TIMER_MS)), cwd, outFile, statusFile, ...command], statusFile };
}

/** Waits for the supervisor (with a backstop that stops it) and reads what it recorded; `st` is absent when it recorded nothing. */
function runSupervisor(launch: { file: string; args: string[] }, statusFile: string, cwd: string, env: NodeJS.ProcessEnv, timeoutSec: number): {
  run: ReturnType<typeof spawnSync>;
  st?: { status?: number | null; signal?: string | null; timedOut?: boolean; error?: string };
} {
  // What runs here is the branch's own code. The supervisor goes behind the fence with it, so it stays the leader of a
  // process group its command can still inspect.
  const fenced = fenceHost(launch.file, launch.args);
  const run = spawnSync(fenced.file, fenced.args,
    { cwd, env, stdio: 'ignore', detached: true, timeout: Math.min((timeoutSec + 15) * 1000, MAX_TIMER_MS), killSignal: 'SIGKILL' } as SpawnSyncOptions); // detached works in spawnSync but is missing from its typings
  try { return { run, st: JSON.parse(fs.readFileSync(statusFile, 'utf8')) }; } catch { return { run }; }
}

/** A shell step of preflight (the testCommand, the typecheck), run under the supervisor so that at the time limit
 *  everything it started is stopped, its own children included; the whole output stays in a log file. `command` is the
 *  step's sh call at build priority, `label` what the check says was run. */
function shellCheck(name: 'tests' | 'typecheck', label: string, command: { file: string; args: string[] }, worktree: string, timeoutSec: number): PreflightCheck {
  // The tests fail on any bad end. A typecheck that did not finish says nothing about the types.
  const failed = (detail: string): PreflightCheck => ({ name, status: name === 'typecheck' ? 'no-verdict' : 'fail', detail });
  const startedAt = Date.now();
  try {
    const own = makeRunDir();
    const log = path.join(own, `${name}.log`);
    const { argv, statusFile } = supervised(own, worktree, timeoutSec, log, [command.file, ...command.args]);
    const { run, st } = runSupervisor({ file: process.execPath, args: argv }, statusFile, worktree, { ...cleanGitEnv(), ELECTRON_RUN_AS_NODE: '1' }, timeoutSec);
    const tail = fs.existsSync(log) ? readTap(log).trim().slice(-OUTPUT_TAIL_CHARS) : '';
    const unfinished = (why: string): PreflightCheck => failed(`${label}: ${name} did not finish: ${why}\nLast output:\n${tail}\nFull log: ${log}`);
    if (!st) return unfinished(`no result from the supervisor (${run.error ? run.error.message : `exit ${run.status}`})`);
    if (st.error) return failed(`${label}: ${st.error}`);
    if (st.timedOut) return unfinished(`timed out after ${timeoutSec}s; the command and everything in its process group was stopped`);
    const detail = `${label} exited ${st.status ?? st.signal}\n${tail}`;
    if (name === 'tests') return { name, status: st.status === 0 ? 'pass' : 'fail', detail };
    // A signal, or a shell that could not start the checker, is no verdict even though the supervisor saw it end.
    const end = classifyTypecheck({ status: st.status ?? null, signal: st.signal ?? null, timedOut: false, output: tail, durationMs: Date.now() - startedAt });
    return { name, status: TYPECHECK_STATUS[end.outcome], detail: end.outcome === 'no-verdict' ? end.detail : detail };
  } catch (e) {
    return failed(`${label}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The standard Node suite as one bounded run under a live supervisor: stdin is /dev/null and output goes
 *  straight to a TAP file in a fresh private directory this function creates (the caller never picks the
 *  destination). The supervisor owns the process group and the timeout; this function only waits for it
 *  (with a backstop that stops the unreaped supervisor itself) and never signals a group. Residual: if the
 *  supervisor is SIGKILLed, a same-group watchdog (pipe EOF) cleans the group up; if the watchdog is killed too,
 *  or the OS reaps the supervisor and the watchdog together, nothing is left to clean the group, and the
 *  caller still does not signal by pid/group (ownership cannot be proven from outside). Every setup,
 *  spawn and read error comes back as a failed check. */
/** Failing test files of a run whose only problem is failing tests (no timeout, leak or incomplete report), keyed by the
 *  run's check; absent for any other failure, so a rerun can never hide those. */
const rerunnableFiles = new WeakMap<PreflightCheck, string[]>();

function runNodeSuiteOnce(worktree: string, timeoutSecIn: unknown, fixedDirs: readonly string[] | undefined, only?: readonly string[], selected?: readonly string[]): PreflightCheck {
  const timeoutSec = boundedSuiteTimeoutSec(timeoutSecIn);
  let tap = '';
  try {
    let files: string[];
    if (only) files = [...only];
    else if (selected === undefined) {
      const dir = path.join(worktree, 'test');
      files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.test.cjs')).sort().map((f) => path.join('test', f)) : [];
      if (!files.length) return failCheck(`node suite: no test/*.test.cjs files in ${worktree}`);
    } else {
      if (!selected.length) return failCheck('node suite: nodeSuiteFiles names no files, so nothing ran');
      const picked = selectSuiteFiles(worktree, selected);
      if (picked.unknown.length) return failCheck(`node suite: not run, unknown test file(s) in ${worktree}: ${picked.unknown.join(', ')} (each must be an existing test/*.test.cjs file)`);
      files = picked.files;
    }
    const label = selected === undefined || only ? 'node suite' : `node suite (${files.join(', ')})`;
    let node: string;
    try { node = suiteNode(fixedDirs); } catch (e) { return failCheck(e instanceof Error ? e.message : String(e)); }
    const own = makeRunDir();
    const suiteTmp = openSuiteTmp(own, worktree, os.tmpdir(), [PREFLIGHT_RUNS_DIR]);
    tap = path.join(own, 'suite.tap');
    const env = cleanGitEnv();
    delete env.NODE_TEST_CONTEXT;
    env.TMPDIR = suiteTmp.dir;
    Object.assign(env, suiteTmp.env);
    const { argv: [script, ...rest], statusFile } = supervised(own, worktree, timeoutSec, tap, [node, ...suiteTmp.nodeArgs, '--test', '--test-reporter=tap', ...files]);
    const lowRun = inBuildPriority(node, [script, ...rest]);
    const { run, st } = runSupervisor(lowRun, statusFile, worktree, env, timeoutSec);
    const finished = suiteTmp.finish();
    const leak = leakDetail(finished);
    const note = realLeakNote(finished);
    const sum = summarizeTap(fs.existsSync(tap) ? readTap(tap) : '');
    const extra = sum.failed.length > MAX_FAILURES_LISTED ? `\n(+${sum.failed.length - MAX_FAILURES_LISTED} more in the TAP)` : '';
    const failedText = sum.failed.length ? `\n${sum.failed.slice(0, MAX_FAILURES_LISTED).join('\n')}${extra}` : '';
    const log = `\nTAP: ${tap}`;
    if (!st) return failCheck(`node suite ended without a result from its supervisor (${run.error ? run.error.message : `exit ${run.status}`})${failedText}${log}`);
    if (st.error) return failCheck(`node suite could not run: ${st.error}${log}`);
    if (st.timedOut) return failCheck(`node suite timed out after ${timeoutSec}s, so the tests did not finish (${sum.ok} ok, ${sum.failed.length} not ok so far)${failedText}\nLast output:\n${readTap(tap).trim().slice(-OUTPUT_TAIL_CHARS)}${log}`);
    const incomplete = suiteIncompleteReason({
      totals: sum.tests === undefined ? undefined : { tests: sum.tests, failed: sum.fail ?? 0 },
      exitStatus: st.status ?? null,
      signal: st.signal,
      timedOut: st.timedOut,
      failures: sum.failed.length
    });
    if (incomplete) return failCheck(`node suite did not report a complete suite: ${incomplete}${failedText}${log}`);
    const check: PreflightCheck = { name: 'tests', status: st.status === 0 && !leak ? 'pass' : 'fail', detail: `${label}: ${sum.tests} tests, ${sum.pass} pass, ${sum.fail} fail${leak ? `\n${leak}` : ''}${note ? `\n${note}` : ''}${failedText}${log}` };
    if (check.status === 'fail' && !leak && sum.failed.length && sum.unlocated === 0 && sum.failedFiles.length) {
      const rel = sum.failedFiles.map((p) => path.relative(worktree, p));
      if (rel.every((p) => p && !p.startsWith('..') && !path.isAbsolute(p))) rerunnableFiles.set(check, rel);
    }
    return check;
  } catch (e) {
    return failCheck(`node suite could not run: ${e instanceof Error ? e.message : String(e)}${tap ? `\nTAP: ${tap}` : ''}`);
  }
}

/** A failed file's name and the first failed-test line under it, for the flake note. */
const FLAKE_NOTE_LIMIT = 5;

/** The node suite once; if only tests failed, the failing files run once more. Green on the rerun passes the check and
 *  names every excused file in its detail (and to `onFlake`), so a flake never passes unseen. A first run that timed
 *  out, leaked or reported incompletely is never rerun, and a rerun that fails keeps the first run's failure. */
export function runNodeSuite(worktree: string, timeoutSecIn?: unknown, fixedDirs?: readonly string[], onFlake?: (flake: { file: string; test: string }) => void, now: () => number = Date.now, selected?: readonly string[]): PreflightCheck {
  const budgetSec = boundedSuiteTimeoutSec(timeoutSecIn);
  const startedAt = now();
  const first = runNodeSuiteOnce(worktree, budgetSec, fixedDirs, undefined, selected);
  const files = rerunnableFiles.get(first);
  if (!files) return first;
  // One budget covers both runs: the rerun gets what the first left, and an exhausted budget skips it rather than
  // falling back to a fresh default.
  const leftSec = budgetSec - (now() - startedAt) / 1000;
  if (leftSec <= 0) return { ...first, detail: `${first.detail}\nrerun of ${files.length} failing file(s) skipped: the ${budgetSec}s budget is spent` };
  const again = runNodeSuiteOnce(worktree, leftSec, fixedDirs, files);
  if (again.status !== 'pass') return { ...first, detail: `${first.detail}\nrerun of ${files.length} failing file(s) also failed: ${again.detail.split('\n')[0]}` };
  const failedLines = first.detail.split('\n').filter((l) => l.startsWith('not ok ')).slice(0, FLAKE_NOTE_LIMIT);
  for (const file of files) onFlake?.({ file, test: failedLines.join('; ') });
  return { name: 'tests', status: 'pass', detail: `node suite flaked, green on a rerun of ${files.join(', ')}; first run: ${first.detail}` };
}

const git = (cwd: string, args: string[]) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitTextEnv() });
const lines = (s: string): string[] => s.split('\n').map((l) => l.trimEnd()).filter(Boolean);

/** Tests run in the worker's worktree, so that worktree must be at the branch tip: a worktree on another branch, or
 *  detached at another commit, would test the wrong code (green or red). A tip that could not be read is a failure too. */
export function tipCheck(worktree: string, branch: string, tip: string): PreflightCheck {
  if (!tip) return { name: 'worktree-tip', status: 'fail', detail: `could not read the tip of ${branch}, so the tests cannot be pinned to it` };
  const head = git(worktree, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']).stdout.trim();
  if (head === tip) return { name: 'worktree-tip', status: 'pass', detail: `worker worktree is at the tip of ${branch}` };
  const on = git(worktree, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim() || 'detached HEAD';
  return { name: 'worktree-tip', status: 'fail', detail: `worktree is on ${on} at ${head || 'an unreadable commit'}, not ${branch} at ${tip}` };
}

/** The worker's tree: git status runs there (a submodule whose `.git` names a pruned gitdir
 *  makes it die), with no tracked changes and no untracked files. */
export function worktreeCheck(worktree: string): PreflightCheck {
  const st = git(worktree, ['status', '--porcelain']);
  if (st.status !== 0) {
    const why = (st.stderr || st.stdout).trim();
    const sub = /not a git repository: (.+?)\/\.\.\//.exec(why)?.[1];
    return { name: 'worktree', status: 'fail', broken: true, detail: `worker worktree ${worktree} is broken${sub ? ` (submodule ${sub} points at a missing gitdir; node tools/worktree-submodule-doctor.cjs <repo> relinks it)` : ''}: git status failed: ${why}` };
  }
  const problems = lines(st.stdout).map((l) => l.startsWith('??') ? `untracked: ${l.slice(3)}` : `changed: ${l.trim()}`);
  return problems.length
    ? { name: 'worktree', status: 'fail', detail: `worker worktree ${worktree}: ${problems.slice(0, 20).join('; ')}` }
    : { name: 'worktree', status: 'pass', detail: 'worker worktree is clean with no untracked files' };
}

/** The repo's own `typecheck` script when the worktree declares one, else null. A repo that declares none gets no check. */
export function typecheckScript(worktree: string): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> };
    const script = pkg.scripts?.typecheck;
    return typeof script === 'string' && script.trim() ? 'typecheck' : null;
  } catch {
    return null;
  }
}

/** The repo's own `scripts/check-release-compile.sh` when the worktree declares it, else null. */
export function releaseCompileScript(worktree: string): string | null {
  try {
    return fs.existsSync(path.join(worktree, RELEASE_COMPILE_SCRIPT)) ? RELEASE_COMPILE_SCRIPT : null;
  } catch {
    return null;
  }
}

/** `npm run typecheck` in the worker's tree, with the repo's node_modules linked in as the tests get them. Runs on every
 *  preflight that finds the script, whatever testCommand says, so a merge cannot land a branch that does not compile. */
export function typecheckChecks(repo: string, worktree: string, timeoutMs: number): PreflightCheck[] {
  return withWorktreeDeps(repo, worktree, () => [shellCheck('typecheck', 'npm run typecheck', inBuildPriority('sh', ['-c', 'npm run typecheck']), worktree, timeoutMs / 1000)]);
}

const TYPECHECK_STATUS: Record<TypecheckOutcome['outcome'], PreflightCheck['status']> = { passed: 'pass', failed: 'fail', 'no-verdict': 'no-verdict' };

/** `npm run typecheck` in a worktree as a child the caller does not wait on; the timeout kills its process group. */
function typecheckRunAsync(worktree: string): Promise<TypecheckOutcome> {
  return new Promise((resolve) => {
    let tail = '';
    let settled = false;
    let timedOut = false;
    const startedAt = Date.now();
    const finish = (end: { status: number | null; signal: string | null; error?: string }): void => {
      if (settled) return;
      settled = true;
      resolve(classifyTypecheck({ ...end, timedOut, output: tail, durationMs: Date.now() - startedAt }));
    };
    const keep = (b: Buffer): void => { tail = (tail + b.toString('utf8')).slice(-OUTPUT_TAIL_CHARS); };
    let child: ReturnType<typeof spawn>;
    try {
      const low = inBuildPriority('sh', ['-c', 'npm run typecheck']);
      const run = fenceHost(low.file, low.args);
      child = spawn(run.file, run.args, { cwd: worktree, env: cleanGitEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      finish({ status: null, signal: null, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const timer = setTimeout(() => { timedOut = true; try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }, liveTimings().typecheckTimeoutMs);
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('error', (e) => { clearTimeout(timer); finish({ status: null, signal: null, error: e.message }); });
    child.on('close', (code, signal) => { clearTimeout(timer); finish({ status: code, signal }); });
  });
}

/** What a worker's declared worktree typechecks as: the same `npm run typecheck` the merge preflight runs, against the
 *  repo that owns the worktree, as a child the caller does not wait on. A repo with no typecheck script passes. */
export async function doneTypecheckAsync(worktree: string): Promise<TypecheckOutcome> {
  if (typecheckScript(worktree) === null) return NO_SCRIPT;
  const startedAt = Date.now();
  // Card 3045: the router starts this check, so its git runs as an async child too.
  const common = await execGit(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir'], cleanGitEnv());
  if (common.status !== 0 || !common.stdout.trim()) return noVerdict('not-started', `typecheck could not find the repo of worker worktree ${worktree}: ${(common.stderr || common.stdout).trim()}`, Date.now() - startedAt);
  const repo = path.dirname(common.stdout.trim());
  const link = acquireWorktreeDepsSync(repo, worktree);
  // Without the repo's node_modules tsc reports errors the branch does not have, so it is not run.
  if (!link.ok) return noVerdict('not-started', `could not link ${path.join(repo, 'node_modules')} into ${worktree}: ${link.error}`, Date.now() - startedAt);
  let result: TypecheckOutcome;
  let gone: DepUnlink;
  try { result = await typecheckRunAsync(worktree); } finally { gone = link.release(); }
  if (result.outcome === 'failed') return { outcome: 'failed', detail: `typecheck failed in ${worktree}: ${result.detail}` };
  if (result.outcome === 'passed' && !gone.ok) return noVerdict('cleanup', `could not remove the node_modules link in ${worktree}, so it stays there after this run: ${gone.error}`, Date.now() - startedAt);
  return result;
}

const NO_SCRIPT: TypecheckOutcome = { outcome: 'passed', detail: 'the repo has no typecheck script' };

export type DoneTypecheckVerdict = { pending: true } | ({ pending: false } & TypecheckOutcome);

/** Settled typecheck results kept for reuse; the oldest goes first past this many worktree heads. */
const DONE_TYPECHECK_CACHE_MAX = 256;

/** Done typechecks running at once; the rest queue, since a restart re-checks every held done together. */
export const DONE_TYPECHECK_CONCURRENCY = 3;

/** The router's done typechecks, one background run per worktree head. take() answers pending until that run settles,
 *  then its outcome for every done at that head, without running tsc again. A run with no verdict is answered the same way
 *  until forgetNoVerdict() drops it, and the take() after that starts the next run. */
export class DoneTypechecks {
  private readonly runs = new Map<string, { outcome: TypecheckOutcome | null; done: Promise<void> }>();
  private readonly queued: Array<() => void> = [];
  private running = 0;

  constructor(
    private readonly check: (worktree: string) => Promise<TypecheckOutcome> = doneTypecheckAsync,
    private readonly hasScript: (worktree: string) => boolean = (w) => typecheckScript(w) !== null,
    private readonly maxRunning = DONE_TYPECHECK_CONCURRENCY
  ) {}

  take(worktree: string, head: string): DoneTypecheckVerdict {
    if (!this.hasScript(worktree)) return { pending: false, ...NO_SCRIPT };
    const key = `${worktree}\0${head}`;
    const run = this.runs.get(key);
    if (!run) {
      let markDone: () => void = () => {};
      const entry = { outcome: null as TypecheckOutcome | null, done: new Promise<void>((r) => { markDone = r; }) };
      this.runs.set(key, entry);
      this.evict();
      this.queued.push(() => {
        this.running++;
        const startedAt = Date.now();
        let started: Promise<TypecheckOutcome>;
        try { started = this.check(worktree); } catch (e) { started = Promise.reject(e); }
        started.then(
          (outcome) => { entry.outcome = outcome; },
          (e) => { entry.outcome = noVerdict('not-started', `typecheck could not run in ${worktree}: ${e instanceof Error ? e.message : String(e)}`, Date.now() - startedAt); }
        ).finally(() => { markDone(); this.running--; this.pump(); });
      });
      this.pump();
      return { pending: true };
    }
    if (!run.outcome) return { pending: true };
    return { pending: false, ...run.outcome };
  }

  /** Drops a settled run that gave no verdict, so the next take() runs the check again. A pass, a failure and a run still
   *  going are kept: two dones held on one head share the re-run. */
  forgetNoVerdict(worktree: string, head: string): void {
    const key = `${worktree}\0${head}`;
    if (this.runs.get(key)?.outcome?.outcome === 'no-verdict') this.runs.delete(key);
  }

  /** True while a run for this worktree head is still going; a head never asked about is not pending. */
  isPending(worktree: string, head: string): boolean {
    const run = this.runs.get(`${worktree}\0${head}`);
    return !!run && !run.outcome;
  }

  /** One promise per run not settled yet, queued ones included; each resolves when its run settles. */
  inFlight(): Promise<void>[] {
    return [...this.runs.values()].filter((r) => !r.outcome).map((r) => r.done);
  }

  private pump(): void {
    while (this.running < this.maxRunning && this.queued.length) this.queued.shift()!();
  }

  private evict(): void {
    for (const [key, run] of this.runs) {
      if (this.runs.size <= DONE_TYPECHECK_CACHE_MAX) return;
      if (run.outcome) this.runs.delete(key);
    }
  }
}

/** The node suite as preflight's checks. A worktree with no node_modules gets the repo's for the run, linked the way
 *  workers get theirs, and the link is removed after, only if this run made it, so the tree ends as it started. With
 *  no node_modules in the repo or the worktree, one test-env check names the missing folder and the suite does not run
 *  (otherwise every test fails on its first require). A worktree's own node_modules is used as it is. */
export function nodeSuiteChecks(repo: string, worktree: string, timeoutSec?: unknown, onSuiteFlake?: (flake: { file: string; test: string }) => void, selected?: readonly string[]): PreflightCheck[] {
  const repoDeps = path.join(repo, 'node_modules');
  const worktreeDeps = path.join(worktree, 'node_modules');
  if (!fs.existsSync(repoDeps) && !fs.existsSync(worktreeDeps) && !isLink(worktreeDeps)) {
    return [{ name: 'test-env', status: 'fail', detail: `${repoDeps} is missing and worker worktree ${worktree} has no node_modules either, so the node suite cannot load its dependencies; run npm install in ${repo} first` }];
  }
  return withWorktreeDeps(repo, worktree, () => [runNodeSuite(worktree, timeoutSec, undefined, onSuiteFlake, undefined, selected)]);
}

/** Run `run` with the repo's node_modules linked into the worktree, then give the link back (only if this run made
 *  it). A failed link or a failed removal is reported as its own test-env check, and `run` still happens, so its real
 *  result is not lost. */
function withWorktreeDeps(repo: string, worktree: string, run: () => PreflightCheck[]): PreflightCheck[] {
  const link = acquireWorktreeDepsSync(repo, worktree);
  const checks: PreflightCheck[] = link.ok ? [] : [{ name: 'test-env', status: 'fail', detail: `could not link ${path.join(repo, 'node_modules')} into ${worktree}: ${link.error}` }];
  try {
    checks.push(...run());
  } finally {
    if (link.ok) {
      const gone = link.release();
      if (!gone.ok) checks.push({ name: 'test-env', status: 'fail', detail: `could not remove the node_modules link in ${worktree}, so it stays there after this run: ${gone.error}` });
    }
  }
  return checks;
}

const isLink = (p: string): boolean => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** A branch with no worktree of its own: a detached worktree at its tip in a fresh temp folder, so the checks
 *  run on the branch's files and never see the main checkout's untracked clutter. `remove` deletes it with git
 *  (never a hand unlink), so the caller needs no delete permission; the repo's node_modules link goes with it. */
export function makeSnapshotWorktree(repo: string, branch: string): { dir: string; remove: () => void } | { error: string } {
  const ref = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
  const tip = git(repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
  if (tip.status !== 0 || !tip.stdout.trim()) return { error: `no worktree was given and branch ${branch} does not exist in ${repo}` };
  let parent: string;
  try { parent = campTempDir('preflight-wt'); } catch (e) { return { error: `could not make a temp folder for the branch worktree: ${e instanceof Error ? e.message : String(e)}` }; }
  const dir = path.join(parent, 'snapshot');
  const add = git(repo, ['worktree', 'add', '--quiet', '--detach', dir, tip.stdout.trim()]);
  if (add.status !== 0) {
    removeTreeSync(parent);
    return { error: `git worktree add for ${branch} failed: ${(add.stderr || add.stdout).trim()}` };
  }
  return {
    dir,
    remove: () => {
      removeWorktreeGuarded(dir, { reason: 'merge preflight tree', force: 1 }, (a) => git(repo, a));
      git(repo, ['worktree', 'prune']);
      removeTreeSync(parent);
    }
  };
}

export function resolveTargetRef(target: string): { ref: string; branch: string } {
  if (target.startsWith('refs/heads/')) {
    return { ref: target, branch: target.slice('refs/heads/'.length) };
  }
  return { ref: `refs/heads/${target}`, branch: target };
}

/** Read-only checks before a `merge`: both trees clean (target repo and worker worktree checked separately), the target fast-forwards to the
 *  branch, the tests pass in the worktree, and the branch adds no stray files. Only
 *  `git fetch` writes (a ref of its own, deleted once read). */
/** True when the given worktree has moved on to another named branch while `branch` still exists in the repo: the pinned
 *  tip is then merged from a snapshot of the repo, as with no worktree, rather than refused. A detached or older HEAD stays refused. */
function worktreeMovedToOtherBranch(o: PreflightOptions): boolean {
  if (!o.worktree || !o.repo || !o.branch) return false;
  const ref = o.branch.startsWith('refs/') ? o.branch : `refs/heads/${o.branch}`;
  if (git(o.repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).status !== 0) return false;
  const on = git(o.worktree, ['symbolic-ref', '-q', 'HEAD']).stdout.trim();
  return on !== '' && on !== ref;
}

export function mergePreflight(o: PreflightOptions): PreflightResult {
  if (worktreeMovedToOtherBranch(o)) return mergePreflight({ ...o, worktree: undefined });
  if (!o.worktree && o.repo && o.branch) {
    const snap = makeSnapshotWorktree(o.repo, o.branch);
    if ('error' in snap) return { ok: false, verdict: 'fail', checks: [], error: snap.error };
    try { return mergePreflight({ ...o, worktree: snap.dir }); } finally { snap.remove(); }
  }
  if (!o.repo || !o.worktree || !o.branch || !o.target) {
    return { ok: false, verdict: 'fail', checks: [], error: 'repo, branch, and target are required (worktree is optional).' };
  }
  const checks: PreflightCheck[] = [];

  const repoDirty = git(o.repo, ['status', '--porcelain', '--untracked-files=no']);
  checks.push(repoDirty.status !== 0
    ? { name: 'clean-tree', status: 'fail', detail: `git status failed in the target repo: ${repoDirty.stderr.trim()}` }
    : lines(repoDirty.stdout).length
      ? { name: 'clean-tree', status: 'fail', detail: lines(repoDirty.stdout).slice(0, 20).map((l) => `target repo: ${l.trim()}`).join('; ') }
      : { name: 'clean-tree', status: 'pass', detail: 'no tracked changes in the target repo' });
  checks.push(worktreeCheck(o.worktree));

  // A worker worktree shares the repo's refs, so a worktree git cannot open still has its branch here.
  const { repo, worktree, branch } = o;
  let fetch = fetchTip(git, repo, worktree, branch);
  if (fetch.status !== 0 && git(o.repo, ['rev-parse', '--verify', '-q', `refs/heads/${o.branch}`]).status === 0) fetch = fetchTip(git, o.repo, '.', `refs/heads/${o.branch}`);
  let added: string[] = [];
  const { ref: targetRef } = resolveTargetRef(o.target);
  if (fetch.status !== 0) {
    checks.push({ name: 'fast-forward', status: 'fail', detail: `git fetch failed: ${(fetch.stderr || fetch.stdout).trim()}` });
  } else {
    const ff = git(o.repo, ['merge-base', '--is-ancestor', targetRef, fetch.sha]);
    const ahead = git(o.repo, ['rev-list', '--count', `${targetRef}..${fetch.sha}`]).stdout.trim();
    checks.push(ff.status === 0
      ? { name: 'fast-forward', status: 'pass', detail: `${o.target} fast-forwards by ${ahead} commit(s)` }
      : { name: 'fast-forward', status: 'fail', detail: `${o.target} has moved past the branch base; rebase ${o.branch} onto ${o.target} (merge would cherry-pick ${ahead} commit(s))` });
    const own = cardBase(o.repo, targetRef, fetch.sha, git);
    added = lines(git(o.repo, ['diff', '--name-only', '--diff-filter=A', own ? `${own}..${fetch.sha}` : `${targetRef}...${fetch.sha}`]).stdout);
    const listed = listAiTrailerCommits(o.repo, cardRevs(o.repo, targetRef, fetch.sha, git) ?? `${targetRef}..${fetch.sha}`, git);
    const hits = 'hits' in listed ? listed.hits : [];
    checks.push('error' in listed
      ? { name: 'trailers', status: 'fail', detail: `could not list ${o.branch} commits for co-author trailers (${listed.error})` }
      : hits.length
        ? { name: 'trailers', status: 'fail', detail: hits.map((h) => `${h.sha.slice(0, 8)} ${h.trailers.join(' | ')}`).join('; ') }
        : { name: 'trailers', status: 'pass', detail: 'no AI co-author trailer on the branch commits' });
  }

  // Tests, typecheck, and release-compile run in the worker's tree, so it must be at the tip.
  const suite = Boolean(o.nodeSuite) || o.nodeSuiteFiles !== undefined;
  const runsTests = Boolean(o.testCommand) || suite;
  const hasTypecheck = typecheckScript(o.worktree) !== null;
  const hasReleaseCompile = releaseCompileScript(o.worktree) !== null;
  const pinned = runsTests || hasTypecheck || hasReleaseCompile ? tipCheck(o.worktree, o.branch, fetch.sha) : null;
  if (pinned) checks.push(pinned);

  if (hasTypecheck) {
    checks.push(...(pinned?.status === 'fail'
      ? [{ name: 'typecheck' as const, status: 'fail' as const, detail: 'not run: the worktree is not at the branch tip (see worktree-tip)' }]
      : typecheckChecks(o.repo, o.worktree, o.typecheckTimeoutMs ?? liveTimings().typecheckTimeoutMs)));
  }

  if (runsTests && pinned?.status === 'fail') {
    checks.push({ name: 'tests', status: 'fail', detail: 'not run: the worktree is not at the branch tip (see worktree-tip)' });
  } else if (o.testCommand) {
    const testCommand = o.testCommand;
    checks.push(...withWorktreeDeps(o.repo, o.worktree, () => [shellCheck('tests', testCommand, inBuildPriority('sh', ['-c', testCommand]), o.worktree!, o.testTimeoutSec || DEFAULT_TEST_TIMEOUT_SEC)]));
  } else if (suite) {
    checks.push(...nodeSuiteChecks(o.repo, o.worktree, o.testTimeoutSec, o.onSuiteFlake, o.nodeSuiteFiles));
  } else {
    checks.push({ name: 'tests', status: o.skipTests ? 'skip' : 'fail', detail: o.skipTests ? 'skipped by request' : 'no testCommand given (pass skipTests to accept that)' });
  }

  const strayAdded = strayPaths(added);
  checks.push(strayAdded.length
    ? { name: 'no-stray-files', status: 'fail', detail: strayAdded.slice(0, 20).map((p) => `added: ${p}`).join('; ') }
    : { name: 'no-stray-files', status: 'pass', detail: `${added.length} added file(s), none stray` });

  return { ...resultOf(checks), ...(fetch.sha ? { tip: fetch.sha } : {}) };
}

function releaseCompileErrorLines(logPath: string | null | undefined): string {
  if (!logPath) return '';
  try {
    const raw = fs.readFileSync(logPath, 'utf8');
    // Library/PackageCache errors are editor-only package noise (e.g. pixel-perfect's URP converter); the broker run
    // still passes with them, so they never name why a run failed.
    const matched = lines(raw).filter((l) => /error CS\d+|RELEASE_COMPILE:/.test(l) && !l.startsWith('Library/PackageCache/'));
    if (matched.length) return matched.slice(0, 20).join('\n');
    return raw.trim().slice(-OUTPUT_TAIL_CHARS);
  } catch {
    return '';
  }
}

export { seedPackageCache } from './packageCacheSeed';
import { seedPackageCache } from './packageCacheSeed';
import { removeWorktreeGuarded } from './worktreeGuard';

/** File kinds a player-script compile needs. Everything else under Assets/ (art, audio, scenes, prefabs) is only
 *  import work: a fresh Library over the full tree ran past the 600 s timeout on GravityTactics (card 2085). */
const COMPILE_ASSET_EXT = new Set(['.cs', '.asmdef', '.asmref', '.dll', '.rsp']);

/** Copy the Assets/ files a script compile needs (plus their .meta and their folders' .meta, which carry the GUIDs
 *  asmdefs reference) from `src` to `dest`, following symlinks. Returns whether anything under `src` was kept. */
function copyCompileAssets(src: string, dest: string): boolean {
  let kept = false;
  for (const name of fs.readdirSync(src)) {
    if (name.endsWith('.meta')) continue;
    const from = path.join(src, name);
    const st = fs.statSync(from);
    if (st.isDirectory()) {
      fs.mkdirSync(path.join(dest, name), { recursive: true });
      if (copyCompileAssets(from, path.join(dest, name))) {
        kept = true;
        if (fs.existsSync(from + '.meta')) fs.copyFileSync(from + '.meta', path.join(dest, name + '.meta'));
      } else removeTreeSync(path.join(dest, name));
    } else if (COMPILE_ASSET_EXT.has(path.extname(name).toLowerCase())) {
      fs.copyFileSync(from, path.join(dest, name));
      if (fs.existsSync(from + '.meta')) fs.copyFileSync(from + '.meta', path.join(dest, name + '.meta'));
      kept = true;
    }
  }
  return kept;
}

/** The gitignored entries under Assets/ that the main checkout has and the worktree lacks, derived from git, not a list. */
function missingIgnoredAssets(repo: string, worktree: string): string[] {
  if (path.resolve(repo) === path.resolve(worktree)) return [];
  const ls = spawnSync('git', ['-C', repo, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--', 'Assets'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (ls.status !== 0) return []; // not a git repo: the compile reports what is missing
  return ls.stdout.split('\0').map((raw) => raw.replace(/\/$/, ''))
    .filter((rel) => rel.startsWith('Assets/') && !fs.existsSync(path.join(worktree, rel)));
}

/** Asset Store plugins (e.g. Assets/Demigiant) are gitignored, so a worktree lacks them and the compile fails with
 *  CS0246. Copies their compile files from the main checkout into the compile project `dest`. The worktree gets nothing:
 *  a link to main's files there would let a later Unity run on it write to main (card 719). */
function copyIgnoredCompileAssets(repo: string, worktree: string, dest: string): void {
  for (const rel of missingIgnoredAssets(repo, worktree)) {
    const from = path.join(repo, rel);
    const to = path.join(dest, rel);
    try {
      if (fs.statSync(from).isDirectory()) {
        fs.mkdirSync(to, { recursive: true });
        if (!copyCompileAssets(from, to)) { removeTreeSync(to); continue; }
      } else if (rel.endsWith('.meta') ? fs.existsSync(to.slice(0, -'.meta'.length)) : COMPILE_ASSET_EXT.has(path.extname(rel).toLowerCase())) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      } else continue;
      // The .meta of the entry and of each folder above it: the worktree's own first, else main's.
      for (let p = rel; p !== 'Assets'; p = path.dirname(p)) {
        const meta = [worktree, repo].map((root) => path.join(root, p + '.meta')).find((m) => fs.existsSync(m));
        if (meta && !fs.existsSync(path.join(dest, p + '.meta'))) fs.copyFileSync(meta, path.join(dest, p + '.meta'));
      }
    } catch { /* unreadable in main: the compile reports what is missing */ }
  }
}

/** A throwaway Unity project holding only what the player-script compile reads: Packages/, ProjectSettings/ and the
 *  script files of Assets/, with the gitignored ones the worktree lacks taken from `repo`. Unity opens it with an empty
 *  Library and imports a few MB, not the whole asset tree.
 *  Null when it cannot be built (the caller then compiles the worktree itself). */
function buildCompileProject(repo: string, worktree: string, parentDir: string): string | null {
  let dir: string | null = null;
  try {
    fs.mkdirSync(parentDir, { recursive: true });
    dir = campTempDir('release-compile', parentDir);
    for (const sub of ['Packages', 'ProjectSettings']) {
      if (fs.existsSync(path.join(worktree, sub))) fs.cpSync(path.join(worktree, sub), path.join(dir, sub), { recursive: true, dereference: true });
    }
    fs.mkdirSync(path.join(dir, 'Assets'), { recursive: true });
    if (fs.existsSync(path.join(worktree, 'Assets'))) copyCompileAssets(path.join(worktree, 'Assets'), path.join(dir, 'Assets'));
    copyIgnoredCompileAssets(repo, worktree, dir);
    return dir;
  } catch {
    if (dir) removeTreeSync(dir);
    return null;
  }
}

/** A broker "project ... does not exist" means the preflight's own temp project was gone: a setup error, not a compile result. */
export function releaseCompileFailDetail(reason: string, errLines: string): string {
  if (/^project .+ does not exist$/.test(reason)) {
    return `release-compile setup error (not a compile failure): ${reason}; the temporary compile project was missing when the broker ran it. Re-run merge_preflight.`;
  }
  if (reason.startsWith(MOUNT_LIMIT_PREFIX) || reason.startsWith(ASSET_OVERLAY_PREFIX)) return `release-compile setup error (not a compile failure): ${reason}`;
  return errLines ? `${reason}\n${errLines}` : reason;
}

function hashCompileTree(root: string, sub: string, h: ReturnType<typeof createHash>, assetsOnly: boolean): void {
  const dir = path.join(root, sub);
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir).sort()) {
    const rel = path.join(sub, name);
    const from = path.join(root, rel);
    if (fs.statSync(from).isDirectory()) { hashCompileTree(root, rel, h, assetsOnly); continue; }
    const ext = path.extname(name).toLowerCase();
    const base = ext === '.meta' ? path.extname(name.slice(0, -5)).toLowerCase() : ext;
    if (assetsOnly && !COMPILE_ASSET_EXT.has(base)) continue;
    h.update(rel + '\0').update(fs.readFileSync(from)).update('\0');
  }
}

/** Hash of every file the player-script compile reads, taken from the compile project before Unity opens it, so it
 *  covers the gitignored plugins too. Null when it cannot be read. */
function compileInputKey(project: string): string | null {
  try {
    const h = createHash('sha256');
    hashCompileTree(project, 'Packages', h, false);
    hashCompileTree(project, 'ProjectSettings', h, false);
    hashCompileTree(project, 'Assets', h, true);
    return h.digest('hex');
  } catch { return null; }
}

function compileCacheFile(hiveRoot: string, key: string): string {
  return path.join(hiveRoot, 'unity-preflight', 'compile-cache', key + '.json');
}

async function runReleaseCompileCheck(o: PreflightOptions): Promise<PreflightCheck> {
  if (!o.hiveRoot || !o.repo || !o.worktree) return runReleaseCompileOn(o, o.worktree);
  // Under the hive root, not /tmp: the preflight can run in a sandbox whose /tmp the broker does not see.
  const project = buildCompileProject(o.repo, o.worktree, path.join(o.hiveRoot, 'unity-preflight', 'projects'));
  if (!project) return runReleaseCompileOn(o, o.worktree);
  try {
    const key = compileInputKey(project);
    if (!key) return await runReleaseCompileOn(o, project);
    const cacheFile = compileCacheFile(o.hiveRoot, key);
    try {
      const hit = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { status?: string; detail?: string };
      if (hit.status === 'pass') return { name: 'release-compile', status: 'pass', detail: `cached pass for unchanged compile inputs (${key.slice(0, 12)}): ${hit.detail ?? ''}` };
    } catch { /* no usable cache entry */ }
    const res = await runReleaseCompileOn(o, project);
    if (res.status === 'pass') {
      try {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        fs.writeFileSync(cacheFile, JSON.stringify({ status: 'pass', detail: res.detail, at: Date.now() }));
      } catch { /* an unwritable cache only costs the next compile */ }
    }
    return res;
  } finally { removeTreeSync(project); }
}

async function runReleaseCompileOn(o: PreflightOptions, project: string | undefined): Promise<PreflightCheck> {
  if (!o.hiveRoot) {
    return { name: 'release-compile', status: 'fail', detail: 'release-compile check could not run: hiveRoot is not configured' };
  }
  const timeoutSec = typeof o.releaseCompileTimeoutSec === 'number' && Number.isFinite(o.releaseCompileTimeoutSec) && o.releaseCompileTimeoutSec > 0
    ? o.releaseCompileTimeoutSec
    : DEFAULT_RELEASE_COMPILE_TIMEOUT_SEC;
  const pollMs = typeof o.releaseCompilePollMs === 'number' && o.releaseCompilePollMs > 0 ? o.releaseCompilePollMs : RELEASE_COMPILE_POLL_MS;
  const reqId = `pf-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const requestsDir = path.join(o.hiveRoot, 'unity-preflight', 'requests');
  const reqPath = path.join(requestsDir, `${reqId}.json`);
  const tmpPath = path.join(requestsDir, `.${reqId}.tmp.${process.pid}`);
  const resultPath = path.join(o.hiveRoot, 'unity-preflight', 'results', reqId, 'result.json');

  if (project && !fs.existsSync(project)) {
    return { name: 'release-compile', status: 'fail', detail: releaseCompileFailDetail(`project ${project} does not exist`, '') };
  }
  fs.mkdirSync(requestsDir, { recursive: true });
  if (o.repo && project) seedPackageCache(o.repo, project);
  fs.writeFileSync(tmpPath, JSON.stringify({
    project,
    executeMethod: 'ReleaseCompileCheck.Run',
    args: ['-quit', '-buildTarget', 'WebGL'],
    timeoutSec
  }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, reqPath);

  const queueWait = brokerQueueWait(() => Date.now(), BROKER_CLAIM_WAIT_MS, timeoutSec * 1000 + 30_000);
  for (;;) {
    try {
      if (fs.existsSync(resultPath)) {
        const res = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as {
          ok?: boolean; exitCode?: number | null; reason?: string; durationSec?: number; logPath?: string | null;
        };
        if (res.ok) {
          return { name: 'release-compile', status: 'pass', detail: `ReleaseCompileCheck.Run passed in ${res.durationSec ?? 0}s` };
        }
        const unityLog = res.logPath && fs.existsSync(res.logPath) ? res.logPath : null;
        // Unity never started (sandbox failure): the only evidence is the console log beside result.json.
        const errLines = releaseCompileErrorLines(unityLog ?? path.join(path.dirname(resultPath), 'console.log'));
        const head = res.reason ?? `ReleaseCompileCheck.Run failed (exit ${res.exitCode ?? 'null'})`;
        return { name: 'release-compile', status: 'fail', detail: releaseCompileFailDetail(head, errLines) };
      }
    } catch { /* retry on next poll if result.json was not ready */ }
    const { claimed, overdue } = queueWait(() => fs.existsSync(reqPath));
    if (overdue) {
      if (claimed) return { name: 'release-compile', status: 'fail', detail: `ReleaseCompileCheck.Run timed out after ${timeoutSec}s waiting for Unity broker result` };
      let startedMeanwhile = false;
      try { fs.unlinkSync(reqPath); } catch (e) { startedMeanwhile = (e as NodeJS.ErrnoException).code === 'ENOENT'; }
      if (!startedMeanwhile) return { name: 'release-compile', status: 'fail', detail: `ReleaseCompileCheck.Run timed out: the Unity broker did not start it within ${Math.round(BROKER_CLAIM_WAIT_MS / 60_000)} min` };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** mergePreflight plus the Unity broker release-compile check when scripts/check-release-compile.sh exists, run where
 *  it is called: the merge evaluation child calls it (mergePreflightAsync), since its git, typecheck and suite wait. */
export async function mergePreflightInPlace(o: PreflightOptions): Promise<PreflightResult> {
  if (worktreeMovedToOtherBranch(o)) return mergePreflightInPlace({ ...o, worktree: undefined });
  if (!o.worktree && o.repo && o.branch) {
    const snap = makeSnapshotWorktree(o.repo, o.branch);
    if ('error' in snap) return { ok: false, verdict: 'fail', checks: [], error: snap.error };
    try { return await mergePreflightInPlace({ ...o, worktree: snap.dir }); } finally { snap.remove(); }
  }
  const base = mergePreflight(o);
  if (base.error || !o.worktree || releaseCompileScript(o.worktree) === null) return base;
  const tip = base.checks.find((c) => c.name === 'worktree-tip');
  const check = tip?.status === 'fail'
    ? { name: 'release-compile' as const, status: 'fail' as const, detail: 'not run: the worktree is not at the branch tip (see worktree-tip)' }
    : await runReleaseCompileCheck(o);
  return { ...base, ...resultOf([...base.checks, check]) };
}

/** Card 3045: preflights get their own child, so a suite of up to NODE_SUITE_MAX_TIMEOUT_SEC never holds the router's
 *  merge evaluations queued behind it. */
const preflightChild = new MergeEvalHost();

const childFailed = (e: unknown): PreflightResult =>
  ({ ok: false, verdict: 'fail', checks: [], error: `merge preflight child failed: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}` });

/** mergePreflight (with the release-compile check) in a child process: nothing here waits on Camp's main thread. In
 *  place only when there is no child entry to run. */
export async function mergePreflightAsync(o: PreflightOptions): Promise<PreflightResult> {
  if (!preflightChild.available()) return mergePreflightInPlace(o);
  try { return await preflightChild.preflight({ ...o, typecheckTimeoutMs: o.typecheckTimeoutMs ?? liveTimings().typecheckTimeoutMs }); } catch (e) { return childFailed(e); }
}
