/**
 * Unity broker: an agent granted `unity` (an open card that needs it, or the agent's override flag) files a request, the harness runs Unity
 * for it in batch mode inside a harness-owned bubblewrap that passes the GPU through.
 *
 * Why a broker: Codex's workspace-write sandbox builds a /dev with no nvidia/dri nodes,
 * so Unity started from inside an agent never gets a GPU. The bwrap here is the one
 * measured to work (RTX device nodes, Unity's licence and user dirs) while refusing
 * writes outside the project, the results folder and Unity's own dirs.
 *
 * Display: even -batchmode Unity opens an X window for its context, and on :0 that window
 * steals the user's focus. Each run gets its own display (Xvfb, or Xephyr drawing into an
 * unmapped window on :0) and the sandbox sees only that display's socket.
 *
 * Queue: <hive>/agents/<id>/unity-requests/<reqId>.json. The directory names the
 * requester; nothing inside the file is trusted to say who asked. Results land in
 * <scratch>/<id>/unity-results/<reqId>/ (see unityResultsBase) and the agent gets an
 * inbox message.
 */
import { agentStamp } from './agentTime';
import { seedPackageCacheAsync, seedConfineArgv, mainCheckoutOf } from './packageCacheSeed';
import { isCardBlocked } from '../shared/waitingOn';
import type { JobResult } from '../shared/jobResults';
import * as nodeFs from 'node:fs';
const fsConstants = nodeFs.constants;
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { inUnityScope, unityGamingProperties } from './agentScope';
import { expandTilde } from './fs';
import { BUNDLED_MESSAGE_TEMPLATES, renderMessageTemplate } from './messageTemplates';
import { UNITY_DISPLAY_HELPER } from './unityDisplayHelper';
import { inReview } from './mergeNote';
import { isWebBuild, webLibraryStore, webLibraryHolder, heldWebLibrary, settleWebLibrary, swapInWebLibrary } from './webLibrary';
import { realAssetSource, makeMountPoints, removeMountPoints, gitignoredAssetMounts, orphanMetaReason, withIgnoredOrphanFolders, mirrorEmptyFolders, type GitignoredAssets, type AssetMount } from './unityAssetMounts';
export * from './unityAssetMounts';

/** The disk and signal boundary of the broker: every fs read/write and liveness probe goes through here. Real by default; tests swap in an in-memory fake with setBrokerOs. */
export type BrokerDisk = Pick<typeof nodeFs, 'copyFileSync' | 'existsSync' | 'mkdirSync' | 'readFileSync' | 'readdirSync' | 'realpathSync' | 'renameSync' | 'statSync' | 'lstatSync' | 'writeFileSync' | 'unlinkSync' | 'openSync' | 'closeSync' | 'accessSync' | 'readSync'>;
export interface BrokerOs { fs: BrokerDisk; kill: (pid: number, sig: NodeJS.Signals | number) => void }
const realBrokerOs: BrokerOs = { fs: nodeFs, kill: (pid, sig) => { process.kill(pid, sig); } };
let os_: BrokerOs = realBrokerOs;
let disk: BrokerDisk = realBrokerOs.fs;
/** Swaps the broker's disk and kill boundary; no argument restores the real one. */
export function setBrokerOs(next?: Partial<BrokerOs>): void { os_ = { ...realBrokerOs, ...next }; disk = os_.fs; }

export const UNITY_TIMEOUT_DEFAULT_SEC = 600;
export const UNITY_TIMEOUT_MAX_SEC = 3600;
/** How long past a run's timeout its display helper waits before reaping the run itself (no Camp
 *  came back to do it). An adopting Camp stops it at the timeout and SIGKILLs after its kill grace,
 *  so it records "timed out" well before the helper steps in. */
export const UNITY_HELPER_REAP_SLACK_SEC = 30;
/** The broker's default wait between SIGTERM and SIGKILL for a run's process group. */
const UNITY_KILL_GRACE_DEFAULT_SEC = 10;
export const DEFAULT_UNITY_EDITOR_ROOT = join(homedir(), 'Unity', 'Hub', 'Editor');
const BWRAP = '/usr/bin/bwrap';
const GPU_NODES = ['/dev/dri', '/dev/nvidia0', '/dev/nvidiactl', '/dev/nvidia-modeset', '/dev/nvidia-uvm', '/dev/nvidia-uvm-tools'];
/** Files the harness writes into a results folder; everything else there is an output. */
const HARNESS_FILES = new Set(['result.json', 'unity.log', 'console.log', 'owner.json', 'boss-watch.json']);
/** In a run's results folder: the Boss notice still owed for the card the run's worker blocked on it. Written when the
 *  card is still blocked at finish, marked notified once the Boss hears (or the card is no longer blocked), so a Camp
 *  restart reads it back and reports the card once. */
const RESULT_WATCH_FILE = 'boss-watch.json';

const BARE_ARGS = ['-runTests', '-quit'];
/** Refused, not forwarded: -nographics makes Unity run on a Null GPU device, so rendering tests fail with
 *  "RenderTexture.Create failed". The broker already gives every run a private display with the GPU. */
const NOGRAPHICS_REASON = '-nographics is not offered: it makes Unity run on a Null GPU device, so rendering tests fail (RenderTexture.Create failed). The broker runs on a private display with the GPU already; drop the flag.';
const VALUE_ARGS = ['-testPlatform', '-testFilter', '-testCategory', '-assemblyNames', '-buildTarget'];
const EXECUTE_METHOD = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const ENV_KEY = /^[A-Z][A-Z0-9_]*$/;
const DENIED_ENV = new Set(['PATH', 'HOME', 'DISPLAY', 'XAUTHORITY', 'MD_UNITY_OUT']);

/** The hive root with symlinks resolved. bwrap cannot make the parents of a bind target reached
 *  through a symlink (hive lives behind /home/.../HarnessAgents -> /media/...), so binds use this. */
export function realHiveRoot(root: string): string {
  try { return disk.realpathSync(root); } catch { return root; }
}

/** The folder an agent's broker results go in: `<scratchRoot>/<agentId>/unity-results`,
 *  or `<agentDir>/unity-results` when there is no scratch root or it cannot be created
 *  (the drive is not mounted). `create` false only reports the path (prompt text). */
export function unityResultsBase(agentDir: string, agentId: string, scratchRoot?: string | null, create = true): string {
  if (scratchRoot) {
    // bwrap cannot make a bind target's parents through a symlink, so bind the real path.
    let root = scratchRoot;
    try { root = disk.realpathSync(scratchRoot); } catch { /* missing: keep as given */ }
    const dir = join(root, agentId, 'unity-results');
    if (!create) { if (disk.existsSync(root)) return dir; }
    else { try { disk.mkdirSync(dir, { recursive: true }); return dir; } catch { /* fall back */ } }
  }
  return join(agentDir, 'unity-results');
}

export interface UnityRequest {
  project: string;
  executeMethod?: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutSec?: number;
  /** The card the worker blocked on this request; its result puts the card back to doing. */
  cardId?: string;
}

/** A card id as the ledger writes it: task-…, snip-…, followup-… (no spaces, no path parts). */
const CARD_ID_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;
/** Minutes a card may stay blocked after its Unity result before the Boss hears of it. */
export const UNITY_RESULT_BOSS_NOTICE_MIN_DEFAULT = 10;
/** Entries a Unity notice's outputs line names before it says how many more (card 2395): a frame
 *  dump used to put thousands of names into one inbox message (90-256 KB). */
export const UNITY_NOTICE_OUTPUTS_SHOWN = 20;
const MS_PER_MIN = 60_000;

function cardIdOf(v: unknown): string | undefined {
  return typeof v === 'string' && CARD_ID_PATTERN.test(v) ? v : undefined;
}

/** The card a request file names, or undefined when it names none or an invalid id. */
function requestCardId(requestPath: string): string | undefined {
  const raw = readJsonOrNull(requestPath);
  return raw && typeof raw === 'object' ? cardIdOf((raw as { cardId?: unknown }).cardId) : undefined;
}

/** The cards an agent's queued or running Unity requests and request_job jobs (card 2493) hold. */
export function unityWaitingCardIds(hiveRoot: string | null | undefined, agentId: string): Set<string> {
  const out = new Set<string>();
  if (!hiveRoot) return out;
  const queues = ['unity-requests', 'job-requests'].map((d) => join(hiveRoot, 'agents', agentId, d));
  for (const dir of queues.flatMap((q) => [q, join(q, '.running')])) {
    let files: string[] = [];
    try { files = disk.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { continue; }
    for (const f of files) {
      const id = requestCardId(join(dir, f));
      if (id) out.add(id);
    }
  }
  return out;
}

/** Why a card a request blocked may not go back to doing, or null when it may. The card must
 *  still be blocked by the worker that filed the request, and not held for a reason of its own
 *  (a parked or backlogged card, a superseded one, an open question for Lime, a finished card
 *  in merge review). */
export function cardResumeRefusal(card: Record<string, unknown> | null | undefined, agentId: string): string | null {
  if (!card) return 'the card is not in the ledger';
  const waitingUnity = Boolean(card.unityBroker) || card.openBrokerRequest === true;
  if (!waitingUnity && card.status !== 'blocked') return `the card is not blocked (it is ${String(card.status)})`;
  if (card.assignee !== agentId) return `the card's assignee is not ${agentId}`;
  if (card.parkedFrom !== undefined) return 'the card was parked by closing time, and unpark restores it';
  if (card.backloggedAt) return 'the card is backlogged';
  if (card.supersededBy) return 'the card is superseded';
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  if (qa.some((q) => q && typeof q === 'object' && !(q as { a?: unknown }).a && !(q as { dismissedAt?: unknown }).dismissedAt)) {
    return 'a question for Lime is open on the card';
  }
  if (inReview(card)) return 'the card is in merge review';
  return null;
}

/** An unnamed request links to its worker's only active card when that card is doing. A blocked card
 *  is never linked implicitly: the worker names it with cardId. */
export function linkableCard(card: Record<string, unknown> | null | undefined): boolean {
  return card?.status === 'doing' && !isCardBlocked(card, []);
}

interface ResultWatch { agentId: string; reqId: string; resultPath: string; dueMs: number }

/** Writes a run's Boss-notice marker beside its result.json; notified is true once the notice is settled. */
function writeResultWatch(cardId: string, w: ResultWatch, notified: boolean): void {
  try {
    disk.writeFileSync(join(dirname(w.resultPath), RESULT_WATCH_FILE),
      JSON.stringify({ cardId, agentId: w.agentId, reqId: w.reqId, resultPath: w.resultPath, dueMs: w.dueMs, notified }, null, 2) + '\n', 'utf8');
  } catch { /* the in-memory watch still runs; a restart then forgets it */ }
}

export interface UnityResult {
  ok: boolean;
  exitCode: number | null;
  reason?: string;
  durationSec: number;
  logPath: string | null;
  outputs: string[];
  /** The failure came from the sandbox itself (no package cache, no network), not the project:
   *  a retry cannot pass it, so the worker reports it instead of resubmitting. */
  environment?: boolean;
  /** The run outlived a Camp restart and this broker adopted it at boot: its exit code comes from unity.log. */
  adopted?: boolean;
  /** Killed as hung after Unity logged its shutdown: the run's work and outputs are complete and kept. */
  outputKept?: boolean;
}

type Checked<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Is `child` the same path as `parent` or below it? Both must already be real paths. */
export function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The project's real path, provided it lies inside the agent's cwd or one of its extra
 *  folders after symlinks and `..` are resolved. A relative project resolves against cwd. */
export function resolveProjectInWorkspace(project: unknown, cwd: string, extraDirs: string[]): Checked<string> {
  if (typeof project !== 'string' || !project.trim()) return { ok: false, reason: 'missing "project"' };
  const p = expandTilde(project.trim());
  const abs = isAbsolute(p) ? p : resolve(expandTilde(cwd), p);
  let real: string;
  try { real = disk.realpathSync(abs); } catch { return { ok: false, reason: `project ${abs} does not exist` }; }
  const roots = [cwd, ...extraDirs].flatMap((r) => {
    try { return [disk.realpathSync(expandTilde(r))]; } catch { return []; }
  });
  if (roots.some((r) => isInside(real, r))) return { ok: true, value: real };
  return { ok: false, reason: `project ${real} is outside this agent's workspace (its folder and extra folders)` };
}

/** The Unity editor binary for a project, from ProjectSettings/ProjectVersion.txt. */
export function unityEditorFor(projectReal: string, editorRoot: string): Checked<{ version: string; editor: string }> {
  const pv = join(projectReal, 'ProjectSettings', 'ProjectVersion.txt');
  let text: string;
  try { text = disk.readFileSync(pv, 'utf8'); } catch { return { ok: false, reason: `not a Unity project: ${pv} is missing` }; }
  const m = /^m_EditorVersion:\s*(\S+)/m.exec(text);
  if (!m || !/^[0-9A-Za-z._-]+$/.test(m[1]) || m[1].startsWith('.')) {
    return { ok: false, reason: `no usable m_EditorVersion in ${pv}` };
  }
  const editor = join(expandTilde(editorRoot), m[1], 'Editor', 'Unity');
  if (!disk.existsSync(editor)) return { ok: false, reason: `Unity ${m[1]} is not installed (expected ${editor})` };
  return { ok: true, value: { version: m[1], editor } };
}

export function checkExecuteMethod(v: unknown): Checked<string | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== 'string' || !EXECUTE_METHOD.test(v)) {
    return { ok: false, reason: '"executeMethod" must look like Namespace.Class.Method (letters, digits, _ and . only)' };
  }
  return { ok: true, value: v };
}

/** The agent's args filtered through the allowlist. -testResults always writes into the
 *  results folder (only its file name is kept), with or without a value. */
export function buildUnityArgs(input: unknown, resultsDir: string): Checked<string[]> {
  if (input === undefined) return { ok: true, value: [] };
  if (!Array.isArray(input) || input.some((a) => typeof a !== 'string')) {
    return { ok: false, reason: '"args" must be an array of strings' };
  }
  const args = input as string[];
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-nographics') return { ok: false, reason: NOGRAPHICS_REASON };
    if (BARE_ARGS.includes(a)) { out.push(a); continue; }
    if (VALUE_ARGS.includes(a)) {
      const v = args[i + 1];
      if (v === undefined || !v.trim() || v.startsWith('-') || /[\0\r\n]/.test(v)) return { ok: false, reason: `${a} needs a value` };
      out.push(a, v);
      i++;
      continue;
    }
    if (a === '-testResults') {
      let name = 'test-results.xml';
      const v = args[i + 1];
      if (v !== undefined && !v.startsWith('-')) {
        i++;
        const b = basename(v.replace(/\\/g, '/'));
        if (b && b !== '.' && b !== '..' && !/[\0\r\n]/.test(b)) name = b;
      }
      out.push(a, join(resultsDir, name));
      continue;
    }
    return {
      ok: false,
      reason: `argument "${a}" is not allowed (allowed: ${[...BARE_ARGS, ...VALUE_ARGS.map((x) => `${x} <value>`), '-testResults'].join(', ')})`
    };
  }
  return { ok: true, value: out };
}

const TEST_FRAMEWORK = 'com.unity.test-framework';
/** The first com.unity.test-framework that runs PlayMode -runTests without hanging silently. */
const PLAYMODE_TEST_FRAMEWORK_MIN: readonly number[] = [1, 4, 0];

function readJsonOrNull(path: string): any {
  try { return JSON.parse(disk.readFileSync(path, 'utf8')); } catch { return null; }
}

/** The test-framework version a project pins: packages-lock.json's resolved version, else
 *  manifest.json's entry (which may be a range). Null when neither names it. */
export function testFrameworkVersion(projectReal: string): string | null {
  const lock = readJsonOrNull(join(projectReal, 'Packages', 'packages-lock.json'));
  const locked = lock?.dependencies?.[TEST_FRAMEWORK]?.version;
  if (typeof locked === 'string' && locked) return locked;
  const manifest = readJsonOrNull(join(projectReal, 'Packages', 'manifest.json'));
  const declared = manifest?.dependencies?.[TEST_FRAMEWORK];
  return typeof declared === 'string' && declared ? declared : null;
}

/** Why a PlayMode -runTests request is refused, or null. Such a run hangs silently on
 *  test-framework below 1.4 and holds a broker slot for the full timeout, so the broker
 *  refuses it up front and names the executeMethod PlayMode harness instead. */
export function playModeRefusal(args: string[] | undefined, projectReal: string): string | null {
  if (!args || !args.includes('-runTests')) return null;
  const i = args.indexOf('-testPlatform');
  if (i < 0 || args[i + 1]?.toLowerCase() !== 'playmode') return null;
  const version = testFrameworkVersion(projectReal);
  const parts = version === null ? null : /(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (!parts) return null;
  const found = [Number(parts[1]), Number(parts[2]), Number(parts[3] ?? 0)];
  const k = found.findIndex((n, idx) => n !== PLAYMODE_TEST_FRAMEWORK_MIN[idx]);
  if (k < 0 || found[k] > PLAYMODE_TEST_FRAMEWORK_MIN[k]) return null;
  return `PlayMode -runTests hangs silently on ${TEST_FRAMEWORK} ${version} (needs 1.4 or later); run PlayMode tests as an executeMethod harness instead, e.g. {"executeMethod":"PresentBoxPlayTests.Run","args":["-quit"]}`;
}

const DEFAULT_TEST_RESULTS = 'test-results.xml';
const NO_TESTS_REASON = 'no tests ran: the -testFilter matched nothing (NUnit wants namespace-qualified names, not bare class names)';

/** The -testResults file a -runTests run writes: the one buildUnityArgs pinned into the
 *  results folder, else the default name the broker adds. */
function testResultsPath(args: string[], resultsDir: string): string {
  const i = args.indexOf('-testResults');
  return i >= 0 && args[i + 1] ? args[i + 1] : join(resultsDir, DEFAULT_TEST_RESULTS);
}

/** Why a -runTests run did not run any test, or null. A filter that matches nothing exits
 *  0 with no results.xml (or total="0"), which must not read as green. */
export function testRunProblem(args: string[] | undefined, resultsDir: string): string | null {
  if (!args || !args.includes('-runTests')) return null;
  let xml: string;
  try { xml = disk.readFileSync(testResultsPath(args, resultsDir), 'utf8'); } catch { return `${NO_TESTS_REASON}; no results.xml was written`; }
  const m = /<test-run\b[^>]*\btotal="(\d+)"/.exec(xml);
  if (!m) return `${NO_TESTS_REASON}; results.xml has no <test-run total>`;
  return Number(m[1]) === 0 ? `${NO_TESTS_REASON}; results.xml total is 0` : null;
}

/** The line Unity writes once a -runTests run has finished and some test failed. A log with it
 *  ran its tests to the end, so its failure is the tests', not an environment cause. */
const TESTS_FAILED_LINE = /^Test run completed\. Exiting with code 2 \(Failed\)\./m;

function unescapeXml(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** The first failing test in a results XML as "<fullname>: <first message line>", or null. */
function firstFailure(xml: string): string | null {
  const starts = [...xml.matchAll(/<test-case\b([^>]*)>/g)];
  for (let i = 0; i < starts.length; i++) {
    const attrs = starts[i][1];
    if (!/\bresult="Failed"/.test(attrs)) continue;
    const name = /\bfullname="([^"]*)"/.exec(attrs)?.[1] ?? /\bname="([^"]*)"/.exec(attrs)?.[1] ?? '?';
    const end = i + 1 < starts.length ? starts[i + 1].index ?? xml.length : xml.length;
    const body = xml.slice(starts[i].index ?? 0, end);
    const msg = /<message><!\[CDATA\[([\s\S]*?)\]\]>/.exec(body)?.[1].trim().split('\n')[0].trim() ?? '';
    const text = unescapeXml(msg).slice(0, 160);
    return text ? `${unescapeXml(name)}: ${text}` : unescapeXml(name);
  }
  return null;
}

/** The reason for a -runTests run whose tests failed: the counts from its results XML and the
 *  first failure. Null when there is no results XML with a failed count to name. */
export function testFailureReason(args: string[] | undefined, resultsDir: string): string | null {
  if (!args || !args.includes('-runTests')) return null;
  let xml: string;
  try { xml = disk.readFileSync(testResultsPath(args, resultsDir), 'utf8'); } catch { return null; }
  const run = /<test-run\b([^>]*)>/.exec(xml);
  if (!run) return null;
  const count = (key: string): number | null => {
    const m = new RegExp(`\\b${key}="(\\d+)"`).exec(run[1]);
    return m ? Number(m[1]) : null;
  };
  const total = count('total');
  const failed = count('failed');
  if (total === null || failed === null || failed === 0) return null;
  const passed = count('passed') ?? 0;
  const skipped = count('skipped') ?? 0;
  const first = firstFailure(xml);
  return `tests failed: ${failed} of ${total} (${passed} passed, ${skipped} skipped)${first ? `; first: ${first}` : ''}`;
}

/** The end of unity.log that the cause classifier reads: the fatal lines are near the end. */
const UNITY_LOG_TAIL_BYTES = 512 * 1024;
/** How many distinct compile errors a failure reason names. */
const COMPILE_ERRORS_NAMED = 3;
const COMPILE_ERROR = /^(\S[^\r\n(]*\.cs)\((\d+),(\d+)\): error (CS\d{4}): (.*)$/gm;

export interface UnityLogProblem { reason: string; environment: boolean }

/** Unity's exit code when its test run finished with failing tests. Such a log belongs to the
 *  tests, so an early line in it is not the cause of the failure. */
const UNITY_TESTS_FAILED_EXIT = 2;
/** A package resolve that Unity reports as fatal: the header, then one line per package. */
const PACKAGE_RESOLVE_HEADER = /An error occurred while resolving packages|Failed to resolve packages/;
const PACKAGE_UNREACHABLE = /^\s*([a-z][\w-]*(?:\.[\w-]+)+)(?: \(dependency\))?: Cannot connect to '([^']+)' \(error code: ([A-Z0-9_]+)\)/m;

/** The first fatal cause in a Unity log as one line, or null. Compile errors come first, since
 *  a run that compiled resolved its packages. Then the package cache is not writable, the
 *  package registry is out of reach, no licence. The cache and registry causes are sandbox
 *  causes (environment); a retry cannot pass them. "Network is unreachable" is not a cause on
 *  its own: Unity logs it on runs that succeed. A run that exited with failing tests is never
 *  classified, since its log's early lines are not its failure. */
export function unityLogProblem(log: string, exitCode: number | null = null): UnityLogProblem | null {
  if (exitCode === UNITY_TESTS_FAILED_EXIT) return null;
  const errors = new Map<string, string>();
  for (const m of log.matchAll(COMPILE_ERROR)) {
    if (m[1].startsWith('Library/PackageCache/')) continue; // editor-only package noise; the run still passes with it
    const key = `${m[1]}:${m[2]} error ${m[4]}`;
    if (!errors.has(key)) errors.set(key, `${key}: ${m[5]}`);
  }
  if (errors.size > 0) {
    const named = [...errors.values()].slice(0, COMPILE_ERRORS_NAMED);
    return { environment: false, reason: `compile errors: ${errors.size} total; first: ${named.join('; ')}` };
  }
  // A package resolve that hits a read-only file system on Unity's package database (a upm folder, under ~/.cache/Unity or elsewhere) is the sandbox cache.
  const cache = /Cache is unavailable: cannot write to cache directory \[([^\]]+)\]|EROFS: read-only file system, access '([^']*\/\.cache\/Unity\/[^']*)'|Failed to resolve packages: EROFS[^\n]*?\baccess '?([^\s']*\/upm\/[^\s']*)/.exec(log);
  if (cache) {
    return { environment: true, reason: `package cache not writable: ${cache[1] ?? cache[2] ?? cache[3]}; packages cannot resolve in the sandbox` };
  }
  const registry = PACKAGE_RESOLVE_HEADER.test(log) ? PACKAGE_UNREACHABLE.exec(log) : null;
  if (registry) {
    return { environment: true, reason: `package registry unreachable: cannot connect to ${registry[2]} (${registry[3]}) while resolving ${registry[1]}; the sandbox has no network, so packages must come from the package cache` };
  }
  if (/No valid (?:Unity )?(?:Editor )?licen[sc]e/i.test(log)) {
    return { environment: false, reason: 'licence failure: Unity found no valid licence for this run' };
  }
  return null;
}

/** The last UNITY_LOG_TAIL_BYTES of a log, whole lines only, or '' when it cannot be read. */
export function readLogTail(path: string): string {
  try {
    const size = disk.statSync(path).size;
    const start = Math.max(0, size - UNITY_LOG_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    const fd = disk.openSync(path, 'r');
    let got = 0;
    try {
      while (got < buf.length) {
        const n = disk.readSync(fd, buf, got, buf.length - got, start + got);
        if (n === 0) break;
        got += n;
      }
    } finally { disk.closeSync(fd); }
    let text = buf.subarray(0, got).toString('utf8');
    // A tail that starts mid-file starts mid-line: drop that partial line.
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl < 0 ? '' : text.slice(nl + 1);
    }
    return text;
  } catch { return ''; }
}

const EARLYOOM_KILL = /earlyoom.*sending SIG(?:TERM|KILL) to process \d+ uid \d+ "Unity/;

/** The earlyoom journal line that killed a Unity run, or null. The victim is matched by the
 *  run's time window (the caller passes only journal text since the run started) and the
 *  process name "Unity", never by pid: Unity's pid lives inside bwrap's pid namespace and
 *  does not match the host pid earlyoom logs. */
export function earlyoomKillLine(journal: string): string | null {
  return journal.split('\n').find((l) => EARLYOOM_KILL.test(l))?.trim() ?? null;
}

/** journalctl args that list earlyoom kill lines since the epoch-ms. "earlyoom" is the
 *  SYSLOG_IDENTIFIER, so it is selected with -t; --grep only sees the MESSAGE field. */
export function earlyoomJournalArgs(sinceMs: number): string[] {
  return ['--since', `@${Math.floor(sinceMs / 1000)}`, '--no-pager', '-o', 'short-iso', '-t', 'earlyoom', '--grep', 'sending SIG'];
}

/** The earlyoom kill reason, quoting the journal line. */
export function earlyoomReason(line: string): string {
  return `killed by earlyoom (low memory), not a test failure; retry when memory is free. Journal: ${line}`;
}

/** The request's env, refusing keys that could steer the loader, the sandbox, Unity's own
 *  switches or the harness's output folder. */
export function filterUnityEnv(input: unknown): Checked<Record<string, string>> {
  if (input === undefined) return { ok: true, value: {} };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, reason: '"env" must be an object of strings' };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (!ENV_KEY.test(k)) return { ok: false, reason: `env key "${k}" must be UPPER_CASE letters, digits and _` };
    if (typeof v !== 'string') return { ok: false, reason: `env ${k} must be a string` };
    if (DENIED_ENV.has(k) || k.startsWith('LD_') || k.startsWith('UNITY_') || k.startsWith('BWRAP')) {
      return { ok: false, reason: `env ${k} is not allowed` };
    }
    out[k] = v;
  }
  return { ok: true, value: out };
}

export function clampTimeoutSec(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return UNITY_TIMEOUT_DEFAULT_SEC;
  return Math.min(UNITY_TIMEOUT_MAX_SEC, Math.max(1, Math.round(v)));
}

/** A Unity editor's comm: "Unity" when started directly, "unityhub-unity-" (the 15-char cut
 *  of unityhub-unity-editor-<version>) when Unity Hub opened it. */
export function isUnityComm(comm: string): boolean {
  return comm === 'Unity' || comm.startsWith('unityhub-unity');
}

/** Running Unity editors, direct or Hub-launched, and the real -projectPath each was given. */
export function listUnityProcesses(procRoot = '/proc'): Array<{ pid: number; projectPath?: string }> {
  const out: Array<{ pid: number; projectPath?: string }> = [];
  let entries: string[] = [];
  try { entries = disk.readdirSync(procRoot); } catch { return out; }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    try {
      if (!isUnityComm(disk.readFileSync(join(procRoot, e, 'comm'), 'utf8').trim())) continue;
      const argv = disk.readFileSync(join(procRoot, e, 'cmdline'), 'utf8').split('\0');
      const i = argv.findIndex((a) => a.toLowerCase() === '-projectpath');
      // An editor's asset import workers are Unity processes of their own, not instances.
      if (argv.some((a) => a.startsWith('AssetImportWorker'))) continue;
      let projectPath = i >= 0 ? argv[i + 1] : undefined;
      if (projectPath) { try { projectPath = disk.realpathSync(projectPath); } catch { /* keep as given */ } }
      out.push({ pid: Number(e), projectPath });
    } catch { /* process exited mid-scan */ }
  }
  return out;
}

/** Seconds without log growth before a run counts as hung (Lime 2026-12-05: a frozen run held the slot 25 min). */
export const UNITY_STALL_MINUTES_DEFAULT = 15;

/** Minutes of no progress after Unity logs its shutdown before the run is killed as hung after work (card unity-exit-hang:
 *  bump-ice-1 wrote all its frames, logged "Cleanup mono", then spun 14 min until the timeout). */
export const UNITY_HUNG_AFTER_WORK_MINUTES_DEFAULT = 2;

/** The configured hung-after-work window in minutes; 0 turns the check off, anything invalid takes the default. */
export function hungMinutesFor(cfg: number | undefined): number {
  return typeof cfg === 'number' && Number.isFinite(cfg) && cfg >= 0 ? cfg : UNITY_HUNG_AFTER_WORK_MINUTES_DEFAULT;
}

function hungAfterWorkReason(minutes: number): string {
  return `hung after work; output kept: Unity logged its shutdown then wrote nothing for ${minutes} minutes; the process group was killed`;
}

const BATCHMODE_CLEAN_EXIT = /^Exiting batchmode successfully now!\s*$/m;
const BATCHMODE_FAILED_LINE = /^(?:Exiting batchmode with failure|Build Finished, Result: Failure)/m;

/** True when the log shows Unity left batchmode cleanly: the success exit line, and no failed build, failure exit or nonzero
 *  "will exit with return code" line anywhere after it was reached (card 563: a clean run killed for lingering is still a success). */
export function unityCleanBatchmodeExit(logText: string): boolean {
  if (!BATCHMODE_CLEAN_EXIT.test(logText) || BATCHMODE_FAILED_LINE.test(logText)) return false;
  const code = unityLogExitCode(logText);
  return code === null || code === 0;
}

function hungCleanNote(minutes: number): string {
  return `Unity exited batchmode successfully but the process lingered ${minutes} minutes after shutdown and was killed`;
}

/** True when the log tail shows Unity began shutting down: a line exactly "Cleanup mono" or a MemoryLeaks utp line. */
export function unityShutdownStarted(logText: string): boolean {
  return logText.split('\n').some((raw) => {
    const line = raw.replace(/\r$/, '');
    return line === 'Cleanup mono' || line.startsWith('##utp:{"type":"MemoryLeaks"');
  });
}

/** Stall window when the request does not set one: a -runTests run (compile, import, play-mode tests) is quiet far longer than a short batch call. */
export const UNITY_STALL_MINUTES_TESTS_DEFAULT = 45;

/** Minutes of silence allowed while a -runTests Unity is still loading the project (before "[Project] Loading completed"). A healthy load logs within a minute or two;
 *  the 2026-12-13 GT gate hangs (two runs) both went silent right after "Unloading 22 Unused Serialized files" and sat 45 minutes holding the slot. */
export const UNITY_LOAD_STALL_MINUTES_DEFAULT = 10;

const PROJECT_LOADED_MARKER = '[Project] Loading completed';
/** Per log: the run that owns the state, where its last scan stopped, and whether the marker was seen (it stays seen). Keeps each tick to the bytes appended since the last one.
 *  The state belongs to one run: a different run key, or the run ending (dropLoadScan), starts the next scan at offset 0 with the marker unseen, whatever the old log held. */
const loadScan = new Map<string, { runKey: string; offset: number; done: boolean }>();
/** Most bytes one projectLoadFinished call reads; a larger unscanned log resumes at the saved offset on the next call, so no tick reads an unbounded log. */
export const LOAD_SCAN_MAX_READ_BYTES = 8 * 1024 * 1024;

/** The scan key of a run: its id and launch time. */
export function runScanKey(id: string, startedMs: number): string { return `${id}@${startedMs}`; }

/** Forget a log's scan state (the run ended). */
export function dropLoadScan(logPath: string): void { loadScan.delete(logPath); }

function readRange(logPath: string, start: number, len: number): Buffer {
  const buf = Buffer.alloc(len);
  const fd = disk.openSync(logPath, 'r');
  let got = 0;
  try {
    while (got < len) {
      const n = disk.readSync(fd, buf, got, len - got, start + got);
      if (n === 0) break;
      got += n;
    }
  } finally { disk.closeSync(fd); }
  return buf.subarray(0, got);
}

/** True once unity.log shows the project finished loading (the tests can start). Reads only what was appended since the last call, at most LOAD_SCAN_MAX_READ_BYTES. */
export function projectLoadFinished(logPath: string, runKey = ''): boolean {
  let seen = loadScan.get(logPath);
  if (!seen || seen.runKey !== runKey) seen = { runKey, offset: 0, done: false };
  try {
    const size = disk.statSync(logPath).size;
    if (size < seen.offset) seen.offset = 0; // shrank under the same run: rescan from the start
    if (!seen.done) {
      // Back up one marker length so a marker split across two reads is still found.
      const start = Math.max(0, seen.offset - PROJECT_LOADED_MARKER.length);
      const end = Math.min(size, start + LOAD_SCAN_MAX_READ_BYTES);
      if (end > start) {
        seen.done = readRange(logPath, start, end - start).toString('utf8').includes(PROJECT_LOADED_MARKER);
        seen.offset = end;
      }
    }
    loadScan.set(logPath, seen);
    if (loadScan.size > LOAD_SCAN_CAP) loadScan.delete(loadScan.keys().next().value as string);
    return seen.done;
  } catch { return false; }
}
const LOAD_SCAN_CAP = 64;

/** The stall window for a run now: the normal one, cut to the load window while a -runTests run has not finished loading its project. A configured value is final. */
export function effectiveStallMinutes(configured: number | undefined, runTests: boolean, logPath: string, loadMinutes = UNITY_LOAD_STALL_MINUTES_DEFAULT, runKey = ''): { minutes: number; loading: boolean } {
  const base = stallMinutesFor(configured, runTests);
  const explicit = typeof configured === 'number' && Number.isFinite(configured) && configured >= 0;
  if (base > 0 && runTests && !explicit && loadMinutes > 0 && loadMinutes < base && !projectLoadFinished(logPath, runKey)) return { minutes: loadMinutes, loading: true };
  return { minutes: base, loading: false };
}

/** The suffix a load-phase stall reason carries: where the log stopped. */
export function loadStallNote(logPath: string): string {
  let last = '';
  try { last = disk.readFileSync(logPath, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? ''; } catch { /* no log */ }
  return ` (Unity hung while loading the project, before "[Project] Loading completed"; unity.log ends at: "${last.slice(0, 160) || 'nothing'}")`;
}

/** Minutes without progress before a run is killed as hung: the config value (0 disables) else the default for the run's kind. */
export function stallMinutesFor(configured: number | undefined, runTests: boolean): number {
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) return configured;
  return runTests ? UNITY_STALL_MINUTES_TESTS_DEFAULT : UNITY_STALL_MINUTES_DEFAULT;
}

/** The last real Library walk per folder: its newest mtime and when it ran. Nothing here is ever made up. */
const libraryWalk = new Map<string, { at: number; newest: number }>();
/** The last real walk of `dir`, if any. */
export function lastLibraryWalk(dir: string): { at: number; newest: number } | undefined { return libraryWalk.get(dir); }
/** Walk `dir` now (up to 5000 lstats on a slow disk) and keep the result. The newest mtime never drops. */
export function walkLibrary(dir: string, nowMs: number): number {
  const newest = Math.max(libraryWalk.get(dir)?.newest ?? 0, newestMtimeMs(dir));
  libraryWalk.delete(dir);
  libraryWalk.set(dir, { at: nowMs, newest });
  if (libraryWalk.size > LOAD_SCAN_CAP) libraryWalk.delete(libraryWalk.keys().next().value as string);
  return newest;
}

/** Newest mtime under `dir`, looking at most `depth` folders down and `cap` entries in total; 0 when it is missing. */
export function newestMtimeMs(dir: string, depth = 3, cap = 5000): number {
  let newest = 0;
  let seen = 0;
  const walk = (d: string, left: number): void => {
    let names: string[] = [];
    try { newest = Math.max(newest, disk.statSync(d).mtimeMs); names = disk.readdirSync(d); } catch { return; }
    for (const n of names) {
      if (++seen > cap) return;
      const f = join(d, n);
      try {
        const st = disk.lstatSync(f);
        newest = Math.max(newest, st.mtimeMs);
        if (st.isDirectory() && left > 0) walk(f, left - 1);
      } catch { /* vanished */ }
    }
  };
  walk(dir, depth);
  return newest;
}

/** A run's last sign of life: unity.log, the console log, or anything new in the project's Library (a long import writes there while the log is quiet). Walks Library. */
export function lastRunProgressMs(resultsDir: string, project: string, sinceMs: number, nowMs: number = Date.now()): number {
  return Math.max(logProgressMs(resultsDir, sinceMs), walkLibrary(join(project, 'Library'), nowMs));
}
function logProgressMs(resultsDir: string, sinceMs: number): number {
  let last = sinceMs;
  for (const f of ['unity.log', 'console.log']) {
    try { last = Math.max(last, disk.statSync(join(resultsDir, f)).mtimeMs); } catch { /* not written yet */ }
  }
  return last;
}

export type QuietVerdict = 'hung' | 'stall' | null;
/** Whether a run is quiet enough to stop: 'hung' (a shutdown line plus `hungMin` quiet, card unity-exit-hang), 'stall' (`stallMin` quiet) or null. 0 disables either.
 *  The last walk's newest Library mtime can only be older than the truth, so a quiet under both windows needs no walk. One that would cross a window walks Library first and decides on that: one walk per decision, none per tick. */
export function runQuietVerdict(resultsDir: string, project: string, sinceMs: number, nowMs: number, hungMin: number, stallMin: number): QuietVerdict {
  let shutdown: boolean | null = null;
  const shutdownStarted = (): boolean => (shutdown ??= unityShutdownStarted(readLogTail(join(resultsDir, 'unity.log'))));
  const verdict = (quietMs: number): QuietVerdict => {
    if (hungMin > 0 && quietMs > hungMin * MS_PER_MIN && shutdownStarted()) return 'hung';
    return stallMin > 0 && quietMs > stallMin * MS_PER_MIN ? 'stall' : null;
  };
  const logLast = logProgressMs(resultsDir, sinceMs);
  const library = join(project, 'Library');
  if (!verdict(nowMs - Math.max(logLast, libraryWalk.get(library)?.newest ?? 0))) return null;
  return verdict(nowMs - Math.max(logLast, walkLibrary(library, nowMs)));
}

/** True when the log has not grown for `stallSec`. A log never written counts from the run's start. */
export function logStalled(logPath: string, sinceMs: number, nowMs: number, stallSec: number): boolean {
  let last = sinceMs;
  try { last = Math.max(sinceMs, disk.statSync(logPath).mtimeMs); } catch { /* no log yet */ }
  return nowMs - last > stallSec * 1000;
}

/** What the next broker needs to adopt a run that outlives its Camp. */
export interface RunOwnerInfo { startedMs: number; timeoutSec: number; project: string }

/** Written into a run's results folder when the broker starts it: which Camp process owns the run,
 *  and (for an agent run) when it started, its timeout and its project, so a broker started by a
 *  Camp restart can adopt it. */
export function writeRunOwner(resultsDir: string, run?: RunOwnerInfo): void {
  try { disk.writeFileSync(join(resultsDir, 'owner.json'), JSON.stringify({ pid: process.pid, start: procStartTicks(process.pid), ...run }) + '\n', 'utf8'); } catch { /* the run still works; it just looks unowned */ }
}

/** Facts about a run that only exist after owner.json is first written: the asset mounts it made and the
 *  systemd scope it runs in, so an adopting broker can undo the one and re-bound the other. */
export interface RunOwnerExtra { mounts?: AssetMount[]; createdMounts?: string[]; scopeUnit?: string }

/** Merges `patch` into the run's owner.json; a missing or unreadable file is left alone. */
export function updateRunOwner(resultsDir: string, patch: RunOwnerExtra & { startedMs?: number }): void {
  try {
    const file = join(resultsDir, 'owner.json');
    const cur = JSON.parse(disk.readFileSync(file, 'utf8'));
    disk.writeFileSync(file, JSON.stringify({ ...cur, ...patch }) + '\n', 'utf8');
  } catch { /* the run works without it; an adoption just cannot clean up after it */ }
}

function extraOwner(owner: unknown): RunOwnerExtra {
  const o = (owner ?? {}) as Record<string, unknown>;
  const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
  const mounts = Array.isArray(o.mounts)
    ? o.mounts.filter((m): m is AssetMount => !!m && typeof (m as AssetMount).src === 'string' && typeof (m as AssetMount).dst === 'string')
    : [];
  return {
    ...(mounts.length ? { mounts } : {}),
    ...(strs(o.createdMounts).length ? { createdMounts: strs(o.createdMounts) } : {}),
    ...(typeof o.scopeUnit === 'string' && o.scopeUnit ? { scopeUnit: o.scopeUnit } : {})
  };
}

/** The run fields of an owner.json, or null when it has none (a run started before card 2417). */
function adoptableOwner(owner: unknown): RunOwnerInfo | null {
  const o = owner as Partial<RunOwnerInfo> | null;
  if (!o || typeof o !== 'object') return null;
  if (typeof o.startedMs !== 'number' || !Number.isFinite(o.startedMs)) return null;
  if (typeof o.timeoutSec !== 'number' || !(o.timeoutSec > 0)) return null;
  if (typeof o.project !== 'string' || !o.project) return null;
  return { startedMs: o.startedMs, timeoutSec: o.timeoutSec, project: o.project };
}

const UNITY_EXIT_LINE = /Application will exit with return code (-?\d+)/g;

/** The exit code Unity's own log reports (its last "will exit with return code N" line), or null. */
export function unityLogExitCode(log: string): number | null {
  let code: number | null = null;
  for (const m of log.matchAll(UNITY_EXIT_LINE)) code = Number(m[1]);
  return code;
}

/** True while any process of the group is alive (EPERM still means it exists). */
function groupAlive(pgid: number): boolean {
  try { os_.kill(-pgid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** True when a live process of group `pgid` still has this run's unity.log as its -logFile. A bare
 *  kill(-pgid, 0) cannot tell the run's group from an unrelated one that reused the number. */
export function groupRunsLog(pgid: number, resultsDir: string, procRoot = '/proc'): boolean {
  const want = join(resultsDir, 'unity.log');
  let entries: string[] = [];
  try { entries = disk.readdirSync(procRoot); } catch { return false; }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    try {
      if (pgidOf(disk.readFileSync(join(procRoot, e, 'stat'), 'utf8')) !== pgid) continue;
      const argv = disk.readFileSync(join(procRoot, e, 'cmdline'), 'utf8').split('\0');
      const i = argv.findIndex((a) => a.toLowerCase() === '-logfile');
      if (i >= 0 && argv[i + 1] === want) return true;
    } catch { /* process exited mid-scan */ }
  }
  return false;
}

function procStartTicks(pid: number): string | null {
  try {
    const stat = disk.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch { return null; }
}

/** True when the Camp process that recorded this run is still alive and is not this process (a pid reused by something else does not count). */
export function ownedByOtherLiveCamp(resultsDir: string): boolean {
  let owner: { pid?: unknown; start?: unknown };
  try { owner = JSON.parse(disk.readFileSync(join(resultsDir, 'owner.json'), 'utf8')); } catch { return false; }
  if (typeof owner.pid !== 'number' || !Number.isInteger(owner.pid) || owner.pid <= 0 || owner.pid === process.pid) return false;
  try { os_.kill(owner.pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') return false; }
  const now = procStartTicks(owner.pid);
  return typeof owner.start !== 'string' || now === null || now === owner.start;
}

export interface OrphanRun { pid: number; pgid: number; agentId: string; reqId: string; resultsDir: string }

/** A run left by the Camp before a restart that this broker took over at boot. */
interface AdoptedRun extends OrphanRun, RunOwnerInfo, RunOwnerExtra {
  agentDir: string;
  requestPath: string;
  args?: string[];
  /** Why the broker is stopping it, once it is. */
  stopping: { why: 'timeout' } | { why: 'stall'; minutes: number; note?: string } | { why: 'hung'; minutes: number } | null;
  hardKillAtMs: number | null;
}

const ADOPTED_SUFFIX = ' (run adopted after a Camp restart)';

const RUN_LOG = /^(.*\/([^/]+)\/unity-results\/([^/]+))\/unity\.log$/;
const PREFLIGHT_RUN_LOG = /^(.*\/unity-preflight\/results\/([^/]+))\/unity\.log$/;

/** Live processes whose -logFile is a broker results folder: Unity or its bwrap, one entry per process group. */
export function listOrphanRuns(procRoot = '/proc'): OrphanRun[] {
  const out = new Map<number, OrphanRun>();
  let entries: string[] = [];
  try { entries = disk.readdirSync(procRoot); } catch { return []; }
  let selfGroup = -1;
  try { selfGroup = pgidOf(disk.readFileSync(join(procRoot, 'self', 'stat'), 'utf8')) ?? -1; } catch { /* no /proc/self */ }
  for (const e of entries) {
    if (!/^\d+$/.test(e) || Number(e) === process.pid) continue;
    try {
      const argv = disk.readFileSync(join(procRoot, e, 'cmdline'), 'utf8').split('\0');
      const i = argv.findIndex((a) => a.toLowerCase() === '-logfile');
      const logArg = i >= 0 ? (argv[i + 1] ?? '') : '';
      const m = RUN_LOG.exec(logArg);
      const pm = m ? null : PREFLIGHT_RUN_LOG.exec(logArg);
      if (!m && !pm) continue;
      const pgid = pgidOf(disk.readFileSync(join(procRoot, e, 'stat'), 'utf8'));
      if (!pgid || pgid === selfGroup || out.has(pgid)) continue;
      out.set(pgid, m
        ? { pid: Number(e), pgid, agentId: m[2], reqId: m[3], resultsDir: m[1] }
        : { pid: Number(e), pgid, agentId: 'unity-preflight', reqId: pm![2], resultsDir: pm![1] });
    } catch { /* process exited mid-scan */ }
  }
  return [...out.values()];
}

function pgidOf(stat: string): number | null {
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const n = Number(rest[2]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Why Unity cannot open this project right now, or null. Never touches the lock file. */
export function projectBusyReason(projectReal: string, procs = listUnityProcesses()): string | null {
  const holder = procs.find((p) => p.projectPath === projectReal);
  if (holder) return `Unity (pid ${holder.pid}) already has ${projectReal} open (holds ${join(projectReal, 'Temp', 'UnityLockfile')})`;
  // A Unity whose project is known and differs cannot hold this lock; only an unidentified one might.
  if (procs.some((p) => p.projectPath === undefined) && disk.existsSync(join(projectReal, 'Temp', 'UnityLockfile'))) {
    return `${join(projectReal, 'Temp', 'UnityLockfile')} exists while a Unity process is running`;
  }
  return null;
}

/** Removes Temp/UnityLockfile when no live Unity has this project open (a killed or crashed
 *  editor leaves it behind); true when it was removed. A lock held by a live editor stays. */
export function clearStaleUnityLock(projectReal: string, procs = listUnityProcesses()): boolean {
  // An unidentified Unity (no readable -projectPath) might be the holder, so its lock stays.
  if (procs.some((p) => p.projectPath === projectReal || p.projectPath === undefined)) return false;
  try { disk.unlinkSync(join(projectReal, 'Temp', 'UnityLockfile')); return true; } catch { return false; }
}

/** Why this project's Library must not be opened, or null: a file directly in Library/ (the
 *  SourceAssetDB/ArtifactDB LMDB files and their locks live there) has more than one hard
 *  link, so it is shared with another tree (`cp -al`). Two Unitys writing one LMDB hang and
 *  then abort with "Database corruption detected". */
export function sharedLibraryReason(projectReal: string): string | null {
  const lib = join(projectReal, 'Library');
  let names: string[];
  try { names = disk.readdirSync(lib); } catch { return null; }
  const shared = names.filter((n) => {
    try { const st = disk.lstatSync(join(lib, n)); return st.isFile() && st.nlink > 1; } catch { return false; }
  });
  if (shared.length === 0) return null;
  return `${lib} is hardlinked to another tree (${shared.slice(0, 3).join(', ')}${shared.length > 3 ? ', ...' : ''} have more than one link); ` +
    'Unity would share its asset database with that tree and corrupt it. Re-copy it with cp -a --reflink=auto (never cp -al), or delete it and let Unity rebuild';
}

/** Pid files a Unity session leaves in Library/ so the next one can stop its lingering
 *  Burst and ILPP servers. Burst's client SIGKILLs the stored pid with no name check, and a
 *  sandboxed run stores pids from its own namespace, where the next run's pid of that number
 *  is usually one of Unity's own threads: the run kills itself (exit 137) ~1.3 s in. On the
 *  host the same number is some unrelated process. */
export const SANDBOX_PID_FILES = ['burst.pid', 'ilpp.pid'];

/** Removes the pid files; call only while no Unity has the project open. Returns those removed. */
export function clearSandboxPidFiles(projectReal: string): string[] {
  const removed: string[] = [];
  for (const name of SANDBOX_PID_FILES) {
    try {
      disk.unlinkSync(join(projectReal, 'Library', name));
      removed.push(name);
    } catch { /* absent */ }
  }
  return removed;
}

/** Where Unity on Linux keeps this project's PlayerPrefs (editor and player alike):
 *  ~/.config/unity3d/<companyName>/<productName>, from ProjectSettings.asset. Every clone
 *  of a game shares it, so concurrent runs would read and overwrite each other's settings. */
export function playerPrefsDir(home: string, projectSettingsText: string): string | null {
  const field = (k: string): string | null => {
    const m = new RegExp(`^\\s*${k}:\\s*(.+?)\\s*$`, 'm').exec(projectSettingsText);
    const v = m?.[1]?.replace(/^['"]|['"]$/g, '').trim();
    return v && !/[/\\]|^\.\.?$/.test(v) ? v : null;
  };
  const company = field('companyName');
  const product = field('productName');
  return company && product ? join(home, '.config', 'unity3d', company, product) : null;
}

/** Unity's per-user folders that must stay writable inside the sandbox. ~/.cache/Unity is the
 *  package manager's cache (UPM): read-only there, a run cannot resolve its packages. */
export function unityUserDirs(home: string, narrowCache: boolean): string[] {
  return [
    join(home, '.config', 'unity3d'),
    join(home, '.local', 'share', 'unity3d'),
    narrowCache ? join(home, '.cache', 'unity3d') : join(home, '.cache'),
    ...(narrowCache ? [join(home, '.cache', 'Unity')] : [])
  ];
}


/** The bwrap argv: the whole filesystem read-only, the GPU nodes and X socket passed in,
 *  and only the project, the results folder and Unity's user dirs writable. */
export function bwrapArgv(o: {
  project: string;
  resultsDir: string;
  userDirs: string[];
  gpuNodes: string[];
  /** The private display's socket, /tmp/.X11-unix/X<n>; never the whole directory. */
  x11Socket: string | null;
  /** A network namespace of its own, so :0's abstract socket (@/tmp/.X11-unix/X0) is out of reach. */
  unshareNet: boolean;
  /** Sound-server sockets to cover. A read-only bind still lets Unity connect to them,
   *  so the game's music would play on the user's speakers. */
  audioSockets?: string[];
  /** Sound-server socket folders (PulseAudio's) to cover with an empty tmpfs. */
  audioDirs?: string[];
  /** Folders laid over a user-dir path for this run only, after the user dirs are bound. */
  overlays?: Array<{ src: string; dst: string; ro?: boolean }>;
  command: string[];
}): string[] {
  return [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    ...o.gpuNodes.flatMap((d) => ['--dev-bind', d, d]),
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--setenv', 'TMPDIR', '/tmp',
    ...(o.audioDirs ?? []).flatMap((d) => ['--tmpfs', d]),
    ...(o.audioSockets ?? []).flatMap((s) => ['--ro-bind', '/dev/null', s]),
    ...(o.x11Socket ? ['--bind', o.x11Socket, o.x11Socket] : []),
    '--bind', o.project, o.project,
    '--bind', o.resultsDir, o.resultsDir,
    ...o.userDirs.flatMap((d) => ['--bind', d, d]),
    ...(o.overlays ?? []).flatMap((m) => [m.ro ? '--ro-bind' : '--bind', m.src, m.dst]),
    '--unshare-pid',
    ...(o.unshareNet ? ['--unshare-net'] : []),
    // No --die-with-parent: a run outlives a Camp restart and the next broker adopts it (card 2417).
    '--',
    ...o.command
  ];
}

/** The user's PipeWire and PulseAudio sockets under XDG_RUNTIME_DIR, so bwrapArgv can cover
 *  them. Only paths that exist are returned: bwrap fails on a mount target that is missing. */
export function audioMounts(runtimeDir: string | undefined): { audioSockets: string[]; audioDirs: string[] } {
  if (!runtimeDir) return { audioSockets: [], audioDirs: [] };
  const audioSockets = ['pipewire-0', 'pipewire-0-manager'].map((n) => join(runtimeDir, n)).filter((s) => disk.existsSync(s));
  const audioDirs = [join(runtimeDir, 'pulse')].filter((d) => disk.existsSync(d));
  return { audioSockets, audioDirs };
}

/** The Unity argv the harness always builds. -force-vulkan is not optional: on a private
 *  display GL falls back to llvmpipe, Vulkan reaches the real GPU. */
export function unityCommand(editor: string, project: string, logPath: string, method: string | undefined, extra: string[]): string[] {
  return [
    editor,
    '-batchmode',
    '-force-vulkan',
    '-projectPath', project,
    '-logFile', logPath,
    ...(method ? ['-executeMethod', method] : []),
    ...extra
  ];
}

/** Unity's environment: the harness env, the request's env, then the private display. The
 *  user's X cookie and any Wayland socket are dropped so only display :n is offered. */
export function unityEnv(base: NodeJS.ProcessEnv, requested: Record<string, string>, display: number, outDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (typeof v === 'string') env[k] = v;
  Object.assign(env, requested);
  delete env.XAUTHORITY;
  delete env.WAYLAND_DISPLAY;
  // Belt and braces with the covered sockets: point both sound clients at nothing.
  env.PULSE_SERVER = 'unix:/nonexistent';
  env.PIPEWIRE_REMOTE = '/nonexistent';
  env.DISPLAY = `:${display}`;
  env.MD_UNITY_OUT = outDir;
  // Games that honour this flag send no telemetry while this is set; a request cannot unset it.
  env.LBS_NO_TELEMETRY = '1';
  return env;
}

/** The helper's first line: "DISPLAY <n> <server pid>" or "ERROR <reason>". Display 0 is
 *  refused even if a server reported it: that is the user's screen. */
export function parseDisplayLine(line: string): { ok: true; display: number; serverPid: number } | { ok: false; reason: string } {
  const t = line.trim();
  const m = /^DISPLAY (\d+) (\d+)$/.exec(t);
  if (m) {
    const display = Number(m[1]);
    if (display === 0) return { ok: false, reason: 'the private display came up as :0' };
    return { ok: true, display, serverPid: Number(m[2]) };
  }
  if (t.startsWith('ERROR ')) return { ok: false, reason: t.slice(6) };
  return { ok: false, reason: t ? `unexpected output from the display helper: ${t.slice(0, 200)}` : 'the display helper exited without starting a display' };
}

/** First executable file named <name> on PATH. */
export function findOnPath(name: string, pathVar = process.env.PATH ?? ''): string | null {
  for (const dir of pathVar.split(':')) {
    if (!dir) continue;
    const p = join(dir, name);
    try {
      if (disk.statSync(p).isFile()) { disk.accessSync(p, fsConstants.X_OK); return p; }
    } catch { /* next */ }
  }
  return null;
}

/** Xvfb when installed (no parent display involved at all), else Xephyr under a hidden parent. */
export function pickDisplayServer(pathVar?: string): string | null {
  return findOnPath('Xvfb', pathVar) ?? findOnPath('Xephyr', pathVar);
}

export interface PrivateDisplay {
  display: number;
  socket: string;
  /** Stops the server and the helper; resolves once the helper has exited. */
  stop(): Promise<void>;
  /** Names the run's process group: when the harness lets go while that group lives (a Camp
   *  restart), the helper keeps the server up until the group is gone. */
  watch?(pgid: number, reapAtMs?: number, killGraceSec?: number): void;
  /** Lets go without stopping; the helper keeps the server while the watched group lives. */
  release?(): void;
  /** The group named by watch(), if any. */
  watching?: number | null;
}

const liveDisplays = new Set<PrivateDisplay>();

/** App quit: a display whose run still lives is let go (its helper keeps it until the run ends, and
 *  the next broker adopts the run); every other display is stopped. Only processes the broker started. */
export function stopAllUnityDisplays(): Promise<void> {
  return Promise.all([...liveDisplays].map((d) => {
    if (d.release && d.watching && groupAlive(d.watching)) { d.release(); return undefined; }
    return d.stop();
  })).then(() => undefined);
}

/** The broker's timer and process-spawn boundaries, injectable so a test drives time and children without waiting or forking. */
export interface BrokerIo {
  spawn: typeof spawn;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(t: ReturnType<typeof setTimeout>): void;
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(t: ReturnType<typeof setInterval>): void;
  /** Signals a process group (negative pid). */
  killGroup(pid: number, sig: NodeJS.Signals): void;
  existsSync(path: string): boolean;
}
export const realBrokerIo: BrokerIo = {
  spawn,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t),
  killGroup: (pid, sig) => { os_.kill(-pid, sig); },
  existsSync: (p) => disk.existsSync(p)
};

/** Starts a private X server through the helper script, outside any sandbox. The helper owns
 *  the server (the server dies with it) and stops it when its stdin closes, so a harness that
 *  dies without cleaning up still takes the display down. Once watch() has named the run's
 *  process group, the helper waits for that group to end first: the run keeps its display
 *  across a Camp restart. */
export function startPrivateDisplay(
  helperPath: string, server: string, env: NodeJS.ProcessEnv, readyTimeoutSec = 30, socketDir = '/tmp/.X11-unix', io: BrokerIo = realBrokerIo
): Promise<PrivateDisplay | { error: string }> {
  return new Promise((resolveStart) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = io.spawn('python3', [helperPath, '1920', '1080', server], { detached: true, stdio: ['pipe', 'pipe', 'ignore'], env });
    } catch (e) {
      resolveStart({ error: `could not start the display helper (${String(e)})` });
      return;
    }
    let exited = false;
    // A write after the helper died is EPIPE on the stream; its exit handler already settles.
    child.stdin?.on('error', () => { /* helper gone */ });
    const exitedP = new Promise<void>((r) => child.once('exit', () => { exited = true; r(); }));
    const killGroup = (sig: NodeJS.Signals): void => {
      try { if (child.pid && !exited) io.killGroup(child.pid, sig); } catch { /* gone */ }
    };
    let stopping: Promise<void> | null = null;
    const handle: PrivateDisplay = {
      display: -1,
      socket: '',
      watching: null,
      watch: (pgid, reapAtMs, killGraceSec) => {
        handle.watching = pgid;
        const reap = reapAtMs !== undefined ? ` ${Math.round(reapAtMs)} ${Math.max(0, Math.round(killGraceSec ?? UNITY_KILL_GRACE_DEFAULT_SEC))}` : '';
        try { child.stdin?.write(`WATCH ${pgid}${reap}\n`); } catch { /* helper gone */ }
      },
      release: () => {
        try { child.stdin?.end(); } catch { /* closed */ }
        liveDisplays.delete(handle);
      },
      stop: () => {
        if (stopping) return stopping;
        stopping = (async () => {
          try { child.stdin?.end(); } catch { /* closed */ }
          const t1 = io.setTimeout(() => killGroup('SIGTERM'), 5000);
          const t2 = io.setTimeout(() => killGroup('SIGKILL'), 8000);
          await exitedP;
          io.clearTimeout(t1);
          io.clearTimeout(t2);
          liveDisplays.delete(handle);
        })();
        return stopping;
      }
    };
    liveDisplays.add(handle);
    let out = '';
    let settled = false;
    const settle = (v: PrivateDisplay | { error: string }): void => {
      if (settled) return;
      settled = true;
      io.clearTimeout(timer);
      if ('error' in v) void handle.stop().then(() => resolveStart(v));
      else resolveStart(v);
    };
    const timer = io.setTimeout(() => settle({ error: `the private display did not start within ${readyTimeoutSec}s` }), readyTimeoutSec * 1000);
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf8');
      const nl = out.indexOf('\n');
      if (nl < 0) return;
      const parsed = parseDisplayLine(out.slice(0, nl));
      if (!parsed.ok) { settle({ error: parsed.reason }); return; }
      const socket = join(socketDir, `X${parsed.display}`);
      if (!io.existsSync(socket)) { settle({ error: `display :${parsed.display} has no socket at ${socket}` }); return; }
      handle.display = parsed.display;
      handle.socket = socket;
      settle(handle);
    });
    child.once('error', (e) => settle({ error: `could not start the display helper (${e.message})` }));
    child.once('exit', () => {
      const first = parseDisplayLine(out.split('\n')[0]);
      settle({ error: first.ok ? 'the display helper exited early' : first.reason });
    });
  });
}

/** The paragraph an agent granted Unity (card needs or override flag) gets in its hive protocol. */
export function unityPromptText(requestsDir: string, resultsDir: string, hiveRoot?: string | null): string {
  return renderMessageTemplate(hiveRoot, 'unityPrompt', {
    requestsDir,
    resultsDir,
    requestsFile: join(requestsDir, '<id>.json'),
    resultsFile: join(resultsDir, '<id>')
  }, BUNDLED_MESSAGE_TEMPLATES.unityPrompt);
}

/** `<hive>/unity-hold.json` {reason, since, allow?: [agentId]}: while it exists the broker
 *  starts no Unity for any agent not in `allow`. Read at every request, so setting or
 *  clearing it needs no restart. */
export const UNITY_HOLD_FILE = 'unity-hold.json';

export interface UnityHold { reason: string; since: string | null; allow: string[] }

/** The hold that applies to `agentId`, or null. A file that cannot be read still holds:
 *  a broken hold must never let runs through. */
export function unityHoldFor(hiveRoot: string, agentId: string): UnityHold | null {
  const file = join(hiveRoot, UNITY_HOLD_FILE);
  if (!disk.existsSync(file)) return null;
  let raw: unknown;
  try { raw = JSON.parse(disk.readFileSync(file, 'utf8')); } catch (e) {
    if (!disk.existsSync(file)) return null;
    return { reason: `${file} is unreadable (${e instanceof Error ? e.message : String(e)})`, since: null, allow: [] };
  }
  const h = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const allow = Array.isArray(h.allow) ? h.allow.filter((a): a is string => typeof a === 'string') : [];
  if (allow.includes(agentId)) return null;
  const reason = typeof h.reason === 'string' && h.reason.trim() ? h.reason.trim() : `${file} gives no reason`;
  return { reason, since: typeof h.since === 'string' ? h.since : null, allow };
}

export function unityHoldReason(hiveRoot: string, agentId: string): string | null {
  const hold = unityHoldFor(hiveRoot, agentId);
  return hold ? `unity-hold: ${hold.reason}` : null;
}

export interface BrokerAgent {
  unity: boolean;
  cwd: string;
  extraDirs: string[];
}

export interface BrokerDeps {
  /** Timer, spawn and process-group-kill boundaries; defaults to the real ones. */
  io?: BrokerIo;
  hiveRoot(): string | null;
  agent(id: string): BrokerAgent | null | undefined;
  /** Delivers an inbox message to the agent through the hive router. */
  notify(id: string, subject: string, body: string, opts?: { progress?: boolean }): void;
  /** Appends to the hive's log.jsonl. */
  log(event: Record<string, unknown>): void;
  editorRoot?(): string | undefined;
  /** Scratch root for results (hiveScratchRoot() in the app); unset keeps them in the agent folder. */
  resultsRoot?(): string | null;
  bwrapPath?: string;
  home?: string;
  /** Bind only ~/.cache/unity3d instead of all of ~/.cache. */
  narrowCache?: boolean;
  /** Seconds between SIGTERM and SIGKILL of the process group on timeout. */
  killGraceSec?: number;
  /** Starts the run's private display; defaults to the helper in <hive>/bin. */
  startDisplay?(): Promise<PrivateDisplay | { error: string }>;
  /** Give Unity its own network namespace, cutting it off from :0's abstract X socket. */
  unshareNet?: boolean;
  /** The gitignored asset folders a project's checkout needs from its main checkout; null when none. */
  gitignoredAssets?(project: string): GitignoredAssets | null;
  /** The checkout whose Library/PackageCache seeds a run's project (the sandbox has no network); unset = the gitignored-assets source. */
  packageCacheSource?(project: string): string | null;
  /** Agent runs at once; read at each request. Unset = UNITY_MAX_CONCURRENT_DEFAULT. */
  maxConcurrent?(): number | undefined;
  /** Seconds between one agent's run starts; read at each request. Unset = the default. */
  agentCooldownSec?(): number | undefined;
  /** Unity editors on the machine; defaults to a /proc scan. */
  unityProcesses?(): Array<{ pid: number; projectPath?: string }>;
  /** System journal text since the epoch-ms; the app runs journalctl. Unset = no earlyoom check. */
  earlyoomJournal?(sinceMs: number): Promise<string>;
  /** Raw /proc/meminfo text; defaults to the real file. May throw. */
  readMeminfo?(): string;
  /** Raw /proc/pressure/memory text; defaults to the real file. May throw. */
  readMemoryPressure?(): string;
  /** Hold new runs below this MemAvailable (GB); read at each request. 0 disables. Unset = default. */
  minMemAvailableGb?(): number | undefined;
  /** Hold new runs above this memory PSI some avg10; read at each request. 0 disables. Unset = default. */
  maxMemPressureAvg10?(): number | undefined;
  /** Minutes without log growth before a run is killed as hung; read at each check. Unset = UNITY_STALL_MINUTES_DEFAULT. */
  stallMinutes?(): number | undefined;
  /** Minutes without progress after Unity logged its shutdown before the run is killed as hung after work. 0 disables; unset = UNITY_HUNG_AFTER_WORK_MINUTES_DEFAULT. */
  hungAfterWorkMinutes?(): number | undefined;
  /** Minutes of silence allowed while a -runTests Unity is still loading its project (default 10). */
  loadStallMinutes?(): number | undefined;
  /** Ms between hung-log checks. Unset = 30000. */
  stallCheckMs?(): number | undefined;
  /** The clock the hung-log check compares file mtimes with. Unset = Date.now; tests inject one (card 3939). */
  stallNow?(): number;
  /** Kills a process group; defaults to SIGKILL on -pgid. */
  killGroup?(pgid: number): void;
  /** A card as the ledger holds it, or null. Unset = no card link (requests' cardId is ignored). */
  card?(id: string): Record<string, unknown> | null;
  /** The cards an agent holds doing or blocked. A request that names no cardId is linked to the only one when filed;
   *  a worker holding two or more must name the card in the request, or the request is refused. */
  activeCardsOf?(agentId: string): string[];
  /** Card 2493: a linked request now holds its card, so the worker may end its turn (hive.markJobWaiting). */
  jobStarted?(agentId: string, cardId: string, reqId: string): boolean;
  /** Card 2493: puts a run's result on its card; move ends the wait and starts a fresh session (hive.recordJobResult). */
  jobResult?(agentId: string, cardId: string, entry: JobResult, move: boolean): 'moved' | 'recorded' | 'not-applied';
  /** Records a Unity wait (unityBroker) on a blocked card; true when it did. Used once at startup for cards blocked before waits were typed. */
  recordUnityWait?(id: string): boolean;
  now?(): number;
  /** Updates cgroup properties on a live Unity systemd scope (test seam; defaults to systemctl --user). */
  setScopeProperties?(unit: string, props: string[]): Promise<void>;
  /** Current gaming-mode state; checked when spawning a new Unity scope. */
  gamingMode?(): boolean;
  /** Wraps a Unity command in a named systemd scope (test seam; defaults to inUnityScope). */
  wrapUnityScope?(unit: string, gamingMode: boolean, file: string, args: string[]): { file: string; args: string[]; scoped: boolean };
  /** Retry delays (ms) when set-property races with systemd-run scope creation. */
  scopeRetryDelaysMs?: number[];
}

/** Lime 11-21: his own editor plus 2 agent runs, inside Unity Personal's 3 instances. */
export const UNITY_MAX_CONCURRENT_DEFAULT = 2;
export const UNITY_AGENT_COOLDOWN_DEFAULT_SEC = 300;
export const UNITY_MACHINE_INSTANCE_LIMIT = 3;
/** One agent editor is ~5 GB; below this a new start risks swap thrash. */
export const UNITY_MIN_MEM_AVAILABLE_GB_DEFAULT = 8;
export const UNITY_MAX_MEM_PSI_AVG10_DEFAULT = 10;
const KB_PER_GB = 1024 * 1024;

function nonNegativeNumber(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
}

/** MemAvailable in GB from /proc/meminfo text, or null when absent. */
export function parseMemAvailableGb(text: string): number | null {
  const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(text);
  return m ? Number(m[1]) / KB_PER_GB : null;
}

/** The `some avg10=` value from /proc/pressure/memory text, or null when absent. */
export function parseMemPsiSomeAvg10(text: string): number | null {
  const m = /^some\b[^\n]*\bavg10=(\d+(?:\.\d+)?)/m.exec(text);
  return m ? Number(m[1]) : null;
}

function nonNegativeInt(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
}

export type HandleOutcome =
  | { status: 'done'; resultPath: string; result: UnityResult }
  | { status: 'deferred'; reason: string };

function defaultSetScopeProperties(unit: string, props: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('systemctl', ['--user', 'set-property', '--runtime', unit, ...props], { timeout: 5000 }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export class UnityBroker {
  /** Real project path → the run holding it. One broker run per project. */
  private readonly running = new Map<string, string>();
  /** Real gitignored-asset source path → the run holding writable mounts from it. */
  private readonly runningAssetSources = new Map<string, string>();
  /** The same runs with start and timeout, for the standup. */
  private readonly runInfo = new Map<string, { id: string; agentId: string; startedMs: number; timeoutSec: number }>();
  /** Stops the spawned Unity of a project's run in flight, by project path. */
  private readonly runCancels = new Map<string, () => void>();
  private ticking = false;
  private recovered = false;
  /** Runs left by the Camp before a restart, keyed agent/req; checked on every tick until Unity exits. */
  private readonly adopted = new Map<string, AdoptedRun>();
  /** Agent id → ms its last run started, for the per-agent cooldown. */
  private readonly lastStart = new Map<string, number>();
  /** Request files whose agent was already told the request is waiting. */
  private readonly deferNotified = new Set<string>();
  /** Request file -> why it still waits on another run, for waits only a full project scan could find. Asked
   *  before the scan each tick, so a queued request costs one scan per wait and not one per tick. */
  private readonly waits = new Map<string, () => string | null>();
  /** Cards a finished request could not resume, whose Boss notice is due at dueMs. */
  private readonly resultWatch = new Map<string, ResultWatch>();
  private watchesRestored = false;
  private legacyMigrated = false;
  private gamingMode = false;
  private scopeSeq = 0;
  private readonly activeScopes = new Set<string>();

  constructor(private readonly deps: BrokerDeps) {}

  /** Toggle cgroup CPU/memory bounds for new and currently running Unity scopes. */
  async setGamingMode(active: boolean): Promise<void> {
    this.gamingMode = active;
    if (this.activeScopes.size === 0) return;
    await Promise.all([...this.activeScopes].map((unit) => this.applyScope(unit, active)));
  }

  /** Sets the gaming-mode properties on one live scope, retrying while systemd settles; stops when the
   *  scope ends or the mode changes again. */
  private async applyScope(unit: string, active: boolean): Promise<void> {
    const props = unityGamingProperties(active);
    const apply = this.deps.setScopeProperties ?? defaultSetScopeProperties;
    const retryDelays = this.deps.scopeRetryDelaysMs ?? [50, 100, 200, 400, 800];
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      if (!this.activeScopes.has(unit) || this.gamingMode !== active) return;
      try {
        await apply(unit, props);
        return;
      } catch {
        if (attempt >= retryDelays.length || !this.activeScopes.has(unit) || this.gamingMode !== active) return;
        await new Promise((r) => (this.deps.io ?? realBrokerIo).setTimeout(() => r(undefined), retryDelays[attempt]));
      }
    }
  }

  /** One poll of every agent's request queue. Runs are started, not awaited, so a long
   *  Unity run never blocks the next tick; a claimed request has already left the queue. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.noticeStillBlocked();
      const root = this.deps.hiveRoot();
      if (!root) return;
      const agentsDir = join(root, 'agents');
      let ids: string[] = [];
      try { ids = disk.readdirSync(agentsDir); } catch { /* no agents dir yet */ }
      if (!this.recovered) {
        this.recovered = true;
        const orphaned = this.reapOrphans(root);
        for (const id of ids) this.recoverInterrupted(root, id, orphaned);
        this.recoverInterruptedPreflight(root, orphaned);
        this.finishUnrecordedOrphans(root, orphaned);
      }
      this.checkAdopted();
      for (const id of ids) {
        const queue = join(agentsDir, id, 'unity-requests');
        let files: string[] = [];
        try { files = disk.readdirSync(queue).filter((f) => f.endsWith('.json')).sort(); } catch { continue; }
        for (const f of files) {
          this.handle(id, join(queue, f)).catch((e) => console.error('[unity] request failed:', e));
        }
      }
      const preflightQueue = join(root, 'unity-preflight', 'requests');
      let pfFiles: string[] = [];
      try { pfFiles = disk.readdirSync(preflightQueue).filter((f) => f.endsWith('.json')).sort(); } catch { /* no preflight queue yet */ }
      for (const f of pfFiles) {
        this.handlePreflight(join(preflightQueue, f)).catch((e) => console.error('[unity] preflight request failed:', e));
      }
    } finally {
      this.ticking = false;
    }
  }

  /** The cards this agent's queued or running Unity requests were filed to resume: a worker
   *  waiting on its own run is not idle, so the no-progress alert skips these cards. */
  waitingCardIds(agentId: string): Set<string> {
    return unityWaitingCardIds(this.deps.hiveRoot(), agentId);
  }

  /** The agent's own scratch folder. The card clones the harness places for its cards live there, so a
   *  request may name one even when the registry still holds an older main folder. Other agents' folders
   *  and everything outside the scratch root stay refused. */
  private ownScratchDirs(agentId: string): string[] {
    const root = this.deps.resultsRoot?.();
    return root ? [join(root, agentId)] : [];
  }

  /** Validates, runs and reports one request file. Everything up to claiming the file runs
   *  synchronously, so a concurrent tick can never pick the same file twice. */
  handle(agentId: string, filePath: string): Promise<HandleOutcome> {
    const root = this.deps.hiveRoot();
    if (!root) return Promise.resolve({ status: 'deferred', reason: 'hive disabled' });
    const agentDir = join(root, 'agents', agentId);
    const reqId = (basename(filePath).replace(/\.json$/i, '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '')) || 'request';
    const reject = (reason: string): Promise<HandleOutcome> =>
      Promise.resolve(this.finish(agentId, reqId, filePath, null, agentDir, { ok: false, exitCode: null, reason, durationSec: 0, logPath: null, outputs: [] }));

    let raw: unknown;
    try { raw = JSON.parse(disk.readFileSync(filePath, 'utf8')); } catch (e) {
      if (!disk.existsSync(filePath)) return Promise.resolve({ status: 'deferred', reason: 'request file vanished' });
      return reject(`request is not valid JSON (${e instanceof Error ? e.message : String(e)})`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return reject('request must be a JSON object');
    const req = raw as Partial<UnityRequest>;
    if (req.cardId !== undefined && cardIdOf(req.cardId) === undefined) {
      return reject('cardId must be the id of the card this request blocks, such as task-20261205151845-1907');
    }
    if (req.cardId === undefined) {
      const active = this.deps.activeCardsOf?.(agentId) ?? [];
      if (active.length > 1) {
        return reject(`you hold ${active.length} active cards (${active.join(', ')}), so this request names none of them: add \"cardId\":\"<one of those ids>\" to the request JSON and refile it`);
      }
      const linked = active[0];
      const linkedCard = linked !== undefined && cardIdOf(linked) !== undefined ? this.deps.card?.(linked) : null;
      if (linked !== undefined && linkedCard && (linkedCard.status === 'blocked' || isCardBlocked(linkedCard, []))) {
        return reject(`your card ${linked} is blocked: pass cardId to link this run to it`);
      }
      if (linked !== undefined && linkableCard(linkedCard)) {
        // Filed to the worker's only active card: the link is typed into the request file itself.
        try { disk.writeFileSync(filePath, JSON.stringify({ ...raw, cardId: linked }, null, 2) + '\n', 'utf8'); } catch { /* unlinked: the no-progress alert applies */ }
      }
    }
    // Card 2493: the run holds its card from here on, so the worker ends its turn; the result moves the card.
    const heldCardId = requestCardId(filePath);
    const heldCard = heldCardId ? this.deps.card?.(heldCardId) ?? null : null;
    if (heldCardId && heldCard && heldCard.assignee === agentId && !heldCard.unityBroker && !isCardBlocked(heldCard, [])) {
      this.deps.jobStarted?.(agentId, heldCardId, reqId);
    }

    const hold = unityHoldFor(root, agentId);
    if (hold) {
      const detail = `The Boss has put a hold on Unity runs${hold.since ? ` since ${agentStamp(hold.since)}` : ''}; resend this request after the hold is cleared.`;
      return Promise.resolve(this.finish(agentId, reqId, filePath, null, agentDir,
        { ok: false, exitCode: null, reason: `unity-hold: ${hold.reason}`, durationSec: 0, logPath: null, outputs: [] }, detail));
    }

    const agent = this.deps.agent(agentId);
    if (!agent) return reject(`agent ${agentId} is not in the registry`);
    if (!agent.unity) return reject('the Unity broker is off for this agent: none of its open cards needs "unity" (the Boss tags a card with needs: ["unity"]), and Edit Agent → Workspace → Unity is off');
    if (process.platform !== 'linux') return reject('the Unity broker runs only on Linux');
    const bwrap = this.deps.bwrapPath ?? BWRAP;
    if (!disk.existsSync(bwrap)) return reject(`${bwrap} is not installed`);

    const project = resolveProjectInWorkspace(req.project, agent.cwd, [...agent.extraDirs, ...this.ownScratchDirs(agentId)]);
    if (!project.ok) return reject(project.reason);
    const editor = unityEditorFor(project.value, this.deps.editorRoot?.() || DEFAULT_UNITY_EDITOR_ROOT);
    if (!editor.ok) return reject(editor.reason);
    const method = checkExecuteMethod(req.executeMethod);
    if (!method.ok) return reject(method.reason);
    const env = filterUnityEnv(req.env);
    if (!env.ok) return reject(env.reason);

    if (this.running.has(project.value)) {
      return Promise.resolve({ status: 'deferred', reason: `broker run ${this.running.get(project.value)} holds ${project.value}` });
    }
    // Before the asset scans below: each lists every tracked .meta of the project and blocks this process, which
    // also carries every agent terminal's keystrokes.
    const waiting = this.slotBusyReason(agentId) ?? this.stillWaiting(filePath);
    if (waiting) return Promise.resolve(this.deferWithNotice(agentId, reqId, filePath, waiting));
    const assets = withIgnoredOrphanFolders(project.value, this.deps.gitignoredAssets?.(project.value) ?? null);
    mirrorEmptyFolders(project.value, assets);
    const plannedAssets = gitignoredAssetMounts(project.value, assets);
    if (!plannedAssets.ok) return reject(plannedAssets.reason);
    const assetMounts = plannedAssets.value;
    const orphans = orphanMetaReason(project.value, assetMounts);
    if (orphans) return reject(orphans);
    const assetSource = assetMounts.length > 0 && assets ? realAssetSource(assets.source) : null;
    const sourceBusy = this.waitOn(filePath, () => this.assetSourceBusyReason(project.value, assetSource));
    if (sourceBusy) return Promise.resolve(this.deferWithNotice(agentId, reqId, filePath, sourceBusy));
    clearStaleUnityLock(project.value, this.unityProcesses());
    const busy = projectBusyReason(project.value, this.unityProcesses());
    if (busy) return reject(busy);
    const shared = sharedLibraryReason(project.value);
    if (shared) return reject(shared);

    const resultsBase = this.resultsBase(agentDir, agentId);
    const resultsDir = this.freshResultsDir(resultsBase, reqId);
    const args = buildUnityArgs(req.args, resultsDir);
    if (!args.ok) return reject(args.reason);
    const playMode = playModeRefusal(args.value, project.value);
    if (playMode) return reject(playMode);
    this.returnHeldWebLibrary(project.value);
    let webStore = isWebBuild(method.value, args.value) ? this.webLibraryStoreFor(project.value) : null;
    if (webStore) {
      const store = webStore;
      const libraryBusy = this.waitOn(filePath, () => this.webLibraryBusyReason(store));
      if (libraryBusy) return Promise.resolve(this.deferWithNotice(agentId, reqId, filePath, libraryBusy));
      const holder = webLibraryHolder(webStore, disk);
      if (holder) this.returnWebLibrary(webStore, holder);
    }
    // Without -testResults Unity writes the XML outside the results folder, where the
    // broker could not tell a run that ran from one that did not.
    if (args.value.includes('-runTests') && !args.value.includes('-testResults')) {
      args.value.push('-testResults', join(resultsDir, DEFAULT_TEST_RESULTS));
    }

    // Claim: out of the queue before anything awaits.
    const runningDir = join(dirname(filePath), '.running');
    const claimed = join(runningDir, basename(filePath));
    try {
      disk.mkdirSync(runningDir, { recursive: true });
      disk.renameSync(filePath, claimed);
    } catch (e) {
      return Promise.resolve({ status: 'deferred', reason: `could not claim the request (${String(e)})` });
    }
    this.running.set(project.value, `${agentId}/${reqId}`);
    if (assetSource) this.runningAssetSources.set(assetSource, `${agentId}/${reqId}`);
    this.lastStart.set(agentId, this.now());
    this.deferNotified.delete(filePath);
    const releaseLocks = (): void => {
      this.running.delete(project.value);
      if (assetSource) this.runningAssetSources.delete(assetSource);
    };
    // Anything that throws between here and run() must release the project, or every
    // later request for it is deferred until the app restarts (a full disk did this).
    let swapped: string | null;
    const timeoutSec = clampTimeoutSec(req.timeoutSec);
    const startedMs = this.now();
    try {
      disk.mkdirSync(resultsDir, { recursive: true });
      writeRunOwner(resultsDir, { startedMs, timeoutSec, project: project.value });
      // The agent can write its own folder, so re-check both binds right before bwrap
      // resolves them: a symlink swapped in after validation must not become writable.
      swapped = bindTargetsSwapped(project.value, resultsDir, resultsBase);
    } catch (e) {
      swapped = `could not prepare the results folder (${e instanceof Error ? e.message : String(e)})`;
    }
    if (swapped) {
      releaseLocks();
      try {
        return Promise.resolve(this.finish(agentId, reqId, claimed, null, agentDir, { ok: false, exitCode: null, reason: swapped, durationSec: 0, logPath: null, outputs: [] }));
      } catch (e) {
        return Promise.resolve({ status: 'deferred', reason: `${swapped}; reporting it failed too (${String(e)})` });
      }
    }

    // Create mount points for gitignored folders the checkout lacks; cleanup removes only what this run created.
    let createdMounts: string[] = [];
    try {
      createdMounts = makeMountPoints(assetMounts);
      // A Camp restart mid-run hands the run to the next broker, which removes these when it ends.
      if (assetMounts.length) updateRunOwner(resultsDir, { mounts: assetMounts, createdMounts });
    } catch (e) {
      swapped = `could not mount the gitignored assets (${e instanceof Error ? e.message : String(e)})`;
    }
    if (swapped) {
      releaseLocks();
      try {
        return Promise.resolve(this.finish(agentId, reqId, claimed, null, agentDir, { ok: false, exitCode: null, reason: swapped, durationSec: 0, logPath: null, outputs: [] }));
      } catch (e) {
        return Promise.resolve({ status: 'deferred', reason: `${swapped}; reporting it failed too (${String(e)})` });
      }
    }

    if (webStore) {
      const failed = swapInWebLibrary(webStore, project.value, disk);
      this.deps.log({ kind: failed ? 'unity-web-library-skipped' : 'unity-web-library-in', agentId, reqId, project: project.value, store: webStore, ...(failed ? { reason: failed } : {}) });
      if (failed) webStore = null;
    }
    this.runInfo.set(project.value, { id: `${agentId}/${reqId}`, agentId, startedMs, timeoutSec });
    const logPath = join(resultsDir, 'unity.log');
    const command = unityCommand(editor.value.editor, project.value, logPath, method.value, args.value);
    this.deps.log({ kind: 'unity-run-start', agentId, reqId, project: project.value, unity: editor.value.version, executeMethod: method.value ?? null, timeoutSec });
    clearSandboxPidFiles(project.value);
    const seeding = (async () => { try {
      // The worktree's own main checkout first, then the configured gitignored-assets source; seeding never overwrites, so a later source only fills gaps.
      const sources = this.deps.packageCacheSource
        ? [this.deps.packageCacheSource(project.value)]
        : [mainCheckoutOf(project.value), this.deps.gitignoredAssets?.(project.value)?.source ?? null];
      for (const source of sources) if (source) await seedPackageCacheAsync(source, project.value, seedConfineArgv(bwrap, project.value));
    } catch { /* seeding is best effort; Unity resolves (or fails) as before */ } })();
    let runStartMs = this.now();
    return seeding
      .then(() => {
        // Unity's clock starts now, not at the claim: a slow seed must not count against the helper reap, the adopted-run timeout or ageSec.
        runStartMs = this.now();
        updateRunOwner(resultsDir, { startedMs: runStartMs });
        this.runInfo.set(project.value, { id: `${agentId}/${reqId}`, agentId, startedMs: runStartMs, timeoutSec });
        return this.run(bwrap, project.value, resultsDir, command, env.value, timeoutSec, assetMounts);
      })
      .then(async (r) => {
        let problem = r.ok ? testRunProblem(args.value, resultsDir) : null;
        const ranTests = !!args.value?.includes('-runTests');
        const notOurKill = /^(timed out|stalled|hung after work|could not start|bwrap failed)/.test(r.reason ?? '');
        if (ranTests && (!r.ok || problem) && !notOurKill && this.deps.earlyoomJournal) {
          try {
            const line = earlyoomKillLine(await this.deps.earlyoomJournal(runStartMs));
            if (line) problem = earlyoomReason(line);
          } catch { /* no journal access: keep the plain reason */ }
        }
        // A failed run names the cause its own log shows, in place of "exited with code N".
        let environment = false;
        if (!problem && !r.ok && !notOurKill) {
          const tail = readLogTail(logPath);
          const cause = unityLogProblem(tail, r.exitCode);
          if (cause) { problem = cause.reason; environment = cause.environment; }
          else if (r.exitCode === UNITY_TESTS_FAILED_EXIT && TESTS_FAILED_LINE.test(tail)) {
            problem = testFailureReason(args.value, resultsDir);
          }
        }
        return this.finish(agentId, reqId, claimed, resultsDir, agentDir,
          { ...r, ...(problem ? { ok: false, reason: problem } : {}), ...(environment ? { environment } : {}), logPath, outputs: [] });
      })
      .finally(() => {
        // The run's pids mean nothing outside its namespace; leave none for the user's editor.
        clearSandboxPidFiles(project.value);
        if (webStore) this.returnWebLibrary(webStore, project.value);
        releaseLocks();
        this.runInfo.delete(project.value);
        dropLoadScan(join(resultsDir, 'unity.log'));
        // Remove only the mount points this run created; a folder the checkout already had stays.
        removeMountPoints(createdMounts, assetMounts);
      });
  }

  /** Validates, runs and reports one system preflight request from <hiveRoot>/unity-preflight/requests.
   *  Respects the run cap, project lock, memory gate, and unity-hold without per-agent cooldown or inbox mail. */
  handlePreflight(filePath: string): Promise<HandleOutcome> {
    const root = this.deps.hiveRoot();
    if (!root) return Promise.resolve({ status: 'deferred', reason: 'hive disabled' });
    const preflightDir = join(root, 'unity-preflight');
    const resultsBase = join(realHiveRoot(root), 'unity-preflight', 'results');
    const reqId = (basename(filePath).replace(/\.json$/i, '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '')) || 'request';
    const reject = (reason: string): Promise<HandleOutcome> =>
      Promise.resolve(this.finishPreflight(reqId, filePath, null, preflightDir, { ok: false, exitCode: null, reason, durationSec: 0, logPath: null, outputs: [] }));

    let raw: unknown;
    try { raw = JSON.parse(disk.readFileSync(filePath, 'utf8')); } catch (e) {
      if (!disk.existsSync(filePath)) return Promise.resolve({ status: 'deferred', reason: 'request file vanished' });
      return reject(`request is not valid JSON (${e instanceof Error ? e.message : String(e)})`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return reject('request must be a JSON object');
    const req = raw as Partial<UnityRequest>;

    const hold = unityHoldFor(root, 'unity-preflight');
    if (hold) return reject(`unity-hold: ${hold.reason}`);
    if (process.platform !== 'linux') return reject('the Unity broker runs only on Linux');
    const bwrap = this.deps.bwrapPath ?? BWRAP;
    if (!disk.existsSync(bwrap)) return reject(`${bwrap} is not installed`);

    if (typeof req.project !== 'string' || !req.project.trim()) return reject('missing "project"');
    let projectReal: string;
    try { projectReal = disk.realpathSync(expandTilde(req.project.trim())); } catch { return reject(`project ${req.project} does not exist`); }
    const editor = unityEditorFor(projectReal, this.deps.editorRoot?.() || DEFAULT_UNITY_EDITOR_ROOT);
    if (!editor.ok) return reject(editor.reason);
    const method = checkExecuteMethod(req.executeMethod);
    if (!method.ok) return reject(method.reason);
    const env = filterUnityEnv(req.env);
    if (!env.ok) return reject(env.reason);

    if (this.running.has(projectReal)) {
      return Promise.resolve({ status: 'deferred', reason: `broker run ${this.running.get(projectReal)} holds ${projectReal}` });
    }
    const waiting = this.machineSlotBusyReason() ?? this.stillWaiting(filePath); // before the scans, as in handle()
    if (waiting) return Promise.resolve({ status: 'deferred', reason: waiting });
    const assets = withIgnoredOrphanFolders(projectReal, this.deps.gitignoredAssets?.(projectReal) ?? null);
    mirrorEmptyFolders(projectReal, assets);
    const plannedAssets = gitignoredAssetMounts(projectReal, assets);
    if (!plannedAssets.ok) return reject(plannedAssets.reason);
    const assetMounts = plannedAssets.value;
    const orphans = orphanMetaReason(projectReal, assetMounts);
    if (orphans) return reject(orphans);
    const assetSource = assetMounts.length > 0 && assets ? realAssetSource(assets.source) : null;
    const sourceBusy = this.waitOn(filePath, () => this.assetSourceBusyReason(projectReal, assetSource));
    if (sourceBusy) return Promise.resolve({ status: 'deferred', reason: sourceBusy });
    clearStaleUnityLock(projectReal, this.unityProcesses());
    const busy = projectBusyReason(projectReal, this.unityProcesses());
    if (busy) return reject(busy);
    const shared = sharedLibraryReason(projectReal);
    if (shared) return reject(shared);

    const resultsDir = this.freshResultsDir(resultsBase, reqId);
    const args = buildUnityArgs(req.args, resultsDir);
    if (!args.ok) return reject(args.reason);
    const playMode = playModeRefusal(args.value, projectReal);
    if (playMode) return reject(playMode);

    const runningDir = join(dirname(filePath), '.running');
    const claimed = join(runningDir, basename(filePath));
    try {
      disk.mkdirSync(runningDir, { recursive: true });
      disk.renameSync(filePath, claimed);
    } catch (e) {
      return Promise.resolve({ status: 'deferred', reason: `could not claim the request (${String(e)})` });
    }
    this.running.set(projectReal, `unity-preflight/${reqId}`);
    if (assetSource) this.runningAssetSources.set(assetSource, `unity-preflight/${reqId}`);
    const releaseLocks = (): void => {
      this.running.delete(projectReal);
      if (assetSource) this.runningAssetSources.delete(assetSource);
    };
    const timeoutSec = clampTimeoutSec(req.timeoutSec);
    const startedMs = this.now();
    let swapped: string | null;
    try {
      disk.mkdirSync(resultsDir, { recursive: true });
      writeRunOwner(resultsDir, { startedMs, timeoutSec, project: projectReal });
      swapped = bindTargetsSwapped(projectReal, resultsDir, resultsBase);
    } catch (e) {
      swapped = `could not prepare the results folder (${e instanceof Error ? e.message : String(e)})`;
    }
    if (swapped) {
      releaseLocks();
      try {
        return Promise.resolve(this.finishPreflight(reqId, claimed, null, preflightDir, { ok: false, exitCode: null, reason: swapped, durationSec: 0, logPath: null, outputs: [] }));
      } catch (e) {
        return Promise.resolve({ status: 'deferred', reason: `${swapped}; reporting it failed too (${String(e)})` });
      }
    }

    let createdMounts: string[] = [];
    try {
      createdMounts = makeMountPoints(assetMounts);
    } catch (e) {
      swapped = `could not mount the gitignored assets (${e instanceof Error ? e.message : String(e)})`;
    }
    if (swapped) {
      releaseLocks();
      try {
        return Promise.resolve(this.finishPreflight(reqId, claimed, null, preflightDir, { ok: false, exitCode: null, reason: swapped, durationSec: 0, logPath: null, outputs: [] }));
      } catch (e) {
        return Promise.resolve({ status: 'deferred', reason: `${swapped}; reporting it failed too (${String(e)})` });
      }
    }

    this.runInfo.set(projectReal, { id: `unity-preflight/${reqId}`, agentId: 'unity-preflight', startedMs, timeoutSec });
    const logPath = join(resultsDir, 'unity.log');
    const command = unityCommand(editor.value.editor, projectReal, logPath, method.value, args.value);
    this.deps.log({ kind: 'unity-preflight-start', reqId, project: projectReal, unity: editor.value.version, executeMethod: method.value ?? null, timeoutSec });
    clearSandboxPidFiles(projectReal);
    return this.run(bwrap, projectReal, resultsDir, command, env.value, timeoutSec, assetMounts)
      .then((r) => {
        let problem: string | null = null;
        let environment = false;
        const notOurKill = /^(timed out|stalled|hung after work|cancelled|could not start|bwrap failed)/.test(r.reason ?? '');
        if (!r.ok && !notOurKill) {
          const tail = readLogTail(logPath);
          const cause = unityLogProblem(tail, r.exitCode);
          if (cause) { problem = cause.reason; environment = cause.environment; }
        }
        return this.finishPreflight(reqId, claimed, resultsDir, preflightDir,
          { ...r, ...(problem ? { ok: false, reason: problem } : {}), ...(environment ? { environment } : {}), logPath, outputs: [] });
      })
      .finally(() => {
        clearSandboxPidFiles(projectReal);
        releaseLocks();
        this.runInfo.delete(projectReal);
        dropLoadScan(join(resultsDir, 'unity.log'));
        removeMountPoints(createdMounts, assetMounts);
      });
  }

  /** Stops a system preflight run its requester gave up on, so it frees its slot now and not at its timeout. False
   *  when no Unity of that request is running yet (still queued, or already finished). */
  cancelPreflight(reqId: string): boolean {
    for (const [project, id] of this.running) {
      if (id !== `unity-preflight/${reqId}`) continue;
      const cancel = this.runCancels.get(project);
      if (!cancel) return false;
      cancel();
      return true;
    }
    return false;
  }

  /** Runs in flight, with how long each has been held and its timeout. */
  activeRuns(): Array<{ id: string; agentId: string; startedMs: number; ageSec: number; timeoutSec: number }> {
    return [...this.runInfo.values()].map((r) => ({ id: r.id, agentId: r.agentId, startedMs: r.startedMs, ageSec: Math.round((this.now() - r.startedMs) / 1000), timeoutSec: r.timeoutSec }));
  }

  /** Why this run must wait for another run sharing the same writable gitignored-asset source,
   *  or null. Serializes clone<->clone on the same source and clone<->main checkout in both directions,
   *  and waits while a Unity outside the broker has the source open. */
  private assetSourceBusyReason(projectReal: string, assetSourceReal: string | null): string | null {
    const onProject = this.runningAssetSources.get(projectReal);
    if (onProject) return `broker run ${onProject} mounts gitignored assets from ${projectReal}`;
    if (!assetSourceReal) return null;
    const onSource = this.runningAssetSources.get(assetSourceReal);
    if (onSource) return `broker run ${onSource} holds gitignored asset source ${assetSourceReal}`;
    const directOnSource = this.running.get(assetSourceReal);
    if (directOnSource) return `broker run ${directOnSource} holds ${assetSourceReal}`;
    // The mounts are writable, so an editor open on the source (Lime's own) would race the run.
    const editor = projectBusyReason(assetSourceReal, this.unityProcesses());
    if (editor) return `gitignored asset source ${assetSourceReal} is in use: ${editor}`;
    return null;
  }

  /** Why the shared WebGL Library is not free, or null. */
  private webLibraryBusyReason(store: string): string | null {
    const holder = webLibraryHolder(store, disk);
    return holder && this.running.has(holder) ? `broker run ${this.running.get(holder)} holds the shared WebGL Library` : null;
  }

  /** Asks `busy` and, while it gives a reason, keeps it as what this request waits on. */
  private waitOn(filePath: string, busy: () => string | null): string | null {
    const reason = busy();
    if (reason) this.waits.set(filePath, busy); else this.waits.delete(filePath);
    return reason;
  }

  /** The reason this request's last scan found, if it still holds; null sends the request through a fresh scan. */
  private stillWaiting(filePath: string): string | null {
    const busy = this.waits.get(filePath);
    return busy ? this.waitOn(filePath, busy) : null;
  }

  /** The shared WebGL Library store for a project's repo; null when results have no scratch root. */
  private webLibraryStoreFor(projectReal: string): string | null {
    const root = this.deps.resultsRoot?.();
    return root ? webLibraryStore(root, mainCheckoutOf(projectReal) ?? projectReal) : null;
  }

  /** Puts the WebGL Library a project holds back in its store. Call only while no run is going in the project. */
  private returnWebLibrary(store: string, projectReal: string): void {
    const failed = settleWebLibrary(store, projectReal, disk);
    if (failed) this.deps.log({ kind: 'unity-web-library-stuck', project: projectReal, store, reason: failed });
  }

  /** A swap a crashed or restarted Camp left in this project is undone before anything else runs in it. */
  private returnHeldWebLibrary(projectReal: string): void {
    const store = heldWebLibrary(projectReal, disk);
    if (store) this.returnWebLibrary(store, projectReal);
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private unityProcesses(): Array<{ pid: number; projectPath?: string }> {
    return (this.deps.unityProcesses ?? listUnityProcesses)();
  }

  /** Why no run may start for this agent yet, or null: its cooldown, the agent-run cap, or
   *  the machine's Unity instance limit. A request held back here stays in the queue. */
  private slotBusyReason(agentId: string): string | null {
    const cooldownMs = nonNegativeInt(this.deps.agentCooldownSec?.(), UNITY_AGENT_COOLDOWN_DEFAULT_SEC) * 1000;
    const last = this.lastStart.get(agentId);
    if (last !== undefined && this.now() - last < cooldownMs) {
      const ago = Math.floor((this.now() - last) / 1000);
      const left = Math.ceil((cooldownMs - (this.now() - last)) / 1000);
      // Fairness only matters when someone else wants the slot; an idle machine need not wait.
      if (this.otherAgentWaiting(agentId) || this.machineSlotBusyReason() !== null) {
        return `cooldown: ${agentId} started a Unity run ${ago}s ago; its next run may start in ${left}s`;
      }
    }
    return this.machineSlotBusyReason();
  }

  /** True when another agent or the preflight queue has a request file queued (claimed runs sit in .running/).
   *  Fails open: with an agents or unity-requests dir that cannot be read, it
   *  reports false, so the per-agent cooldown is skipped rather than holding an agent up on a guess. */
  private otherAgentWaiting(agentId: string): boolean {
    const root = this.deps.hiveRoot();
    if (!root) return false;
    try {
      const pre = join(root, 'unity-preflight', 'requests');
      if (disk.readdirSync(pre).some((f) => this.isLiveRequestFile(join(pre, f)))) return true;
    } catch { /* no preflight queue */ }
    const agentsDir = join(root, 'agents');
    let ids: string[] = [];
    try { ids = disk.readdirSync(agentsDir); } catch { return false; }
    return ids.some((id) => {
      if (id === agentId) return false;
      const dir = join(agentsDir, id, 'unity-requests');
      try { return disk.readdirSync(dir).some((f) => this.isLiveRequestFile(join(dir, f))); } catch { return false; }
    });
  }

  /** A queued request the tick can still run: a regular .json file holding a JSON object. Age does not matter:
   *  a request deferred by the memory gate or run cap for hours is still a waiter. Malformed leftovers are not. */
  private isLiveRequestFile(file: string): boolean {
    if (!file.endsWith('.json')) return false;
    try {
      if (!disk.statSync(file).isFile()) return false;
      const body: unknown = JSON.parse(disk.readFileSync(file, 'utf8'));
      return typeof body === 'object' && body !== null && !Array.isArray(body);
    } catch { return false; }
  }

  /** Machine-wide run cap, Unity instance limit, and memory gate shared by agent and preflight queues. */
  private machineSlotBusyReason(): string | null {
    const max = nonNegativeInt(this.deps.maxConcurrent?.(), UNITY_MAX_CONCURRENT_DEFAULT);
    if (this.running.size >= max) {
      return `${this.running.size} agent Unity runs are running (cap ${max}); this one starts when a slot frees`;
    }
    // Broker runs count from this.running: a claimed run may not have spawned Unity yet.
    const outside = this.unityProcesses()
      .filter((p) => !(p.projectPath && this.running.has(p.projectPath))).length;
    const total = outside + this.running.size;
    if (total + 1 > UNITY_MACHINE_INSTANCE_LIMIT) {
      return `${total} Unity instances are already running on this machine (limit ${UNITY_MACHINE_INSTANCE_LIMIT}); this one starts when one exits`;
    }
    return this.memoryBusyReason();
  }

  /** Holds a start while the machine is short of memory. A signal that cannot be read is
   *  skipped with a warning, so a missing /proc never blocks runs. */
  private memoryBusyReason(): string | null {
    const minGb = nonNegativeNumber(this.deps.minMemAvailableGb?.(), UNITY_MIN_MEM_AVAILABLE_GB_DEFAULT);
    const maxPsi = nonNegativeNumber(this.deps.maxMemPressureAvg10?.(), UNITY_MAX_MEM_PSI_AVG10_DEFAULT);
    if (minGb > 0) {
      const gb = this.readSignal('MemAvailable', this.deps.readMeminfo ?? (() => disk.readFileSync('/proc/meminfo', 'utf8')), parseMemAvailableGb);
      if (gb !== null && gb < minGb) {
        return `memory is tight: MemAvailable ${gb.toFixed(1)} GB < ${minGb} GB; this one starts when memory frees`;
      }
    }
    if (maxPsi > 0) {
      const psi = this.readSignal('memory PSI', this.deps.readMemoryPressure ?? (() => disk.readFileSync('/proc/pressure/memory', 'utf8')), parseMemPsiSomeAvg10);
      if (psi !== null && psi > maxPsi) {
        return `memory is tight: PSI some avg10 ${psi.toFixed(1)} > ${maxPsi}; this one starts when pressure eases`;
      }
    }
    return null;
  }

  private readSignal(name: string, read: () => string, parse: (t: string) => number | null): number | null {
    try {
      const v = parse(read());
      if (v === null) this.deps.log({ kind: 'unity-broker-warn', message: `mem gate: ${name} unparseable; signal skipped` });
      return v;
    } catch (err) {
      this.deps.log({ kind: 'unity-broker-warn', message: `mem gate: ${name} unreadable (${err instanceof Error ? err.message : String(err)}); signal skipped` });
      return null;
    }
  }

  /** Defers a request and tells its agent once per request file, not on every tick. */
  private deferWithNotice(agentId: string, reqId: string, filePath: string, reason: string): HandleOutcome {
    if (!this.deferNotified.has(filePath)) {
      this.deferNotified.add(filePath);
      this.deps.notify(agentId, `Unity request ${reqId} is queued`,
        `Your Unity request ${reqId} waits in the queue: ${reason}. Leave the file where it is; the broker starts it on its own.`, { progress: true });
    }
    return { status: 'deferred', reason };
  }

  /** Brings up the run's private display, runs Unity on it, and always takes it down. Never
   *  falls back to the user's display. */
  private async run(
    bwrap: string, project: string, resultsDir: string, command: string[],
    requestedEnv: Record<string, string>, timeoutSec: number, assetMounts: AssetMount[] = []
  ): Promise<Omit<UnityResult, 'logPath' | 'outputs'>> {
    const display = await (this.deps.startDisplay ? this.deps.startDisplay() : this.defaultDisplay());
    if ('error' in display) {
      return { ok: false, exitCode: null, reason: `could not start a private display, so Unity was not run: ${display.error}`, durationSec: 0 };
    }
    try {
      return await this.runOnDisplay(bwrap, project, resultsDir, command,
        unityEnv(process.env, requestedEnv, display.display, resultsDir), timeoutSec, display.socket, assetMounts,
        (pgid) => display.watch?.(pgid, this.helperReapAtMs(resultsDir, timeoutSec), this.deps.killGraceSec ?? UNITY_KILL_GRACE_DEFAULT_SEC));
    } finally {
      await display.stop();
    }
  }

  /** When the display helper reaps this run if no Camp is left to: the owner.json start (the
   *  clock an adopting Camp times out on) plus the timeout and the slack. */
  private helperReapAtMs(resultsDir: string, timeoutSec: number): number {
    const startedMs = adoptableOwner(readJsonOrNull(join(resultsDir, 'owner.json')))?.startedMs ?? this.now();
    return startedMs + (timeoutSec + UNITY_HELPER_REAP_SLACK_SEC) * 1000;
  }

  private defaultDisplay(): Promise<PrivateDisplay | { error: string }> {
    const root = this.deps.hiveRoot();
    if (!root) return Promise.resolve({ error: 'hive disabled' });
    const server = pickDisplayServer();
    if (!server) return Promise.resolve({ error: 'neither Xvfb nor Xephyr is installed' });
    const helper = join(root, 'bin', 'unity-display.py');
    try {
      disk.mkdirSync(dirname(helper), { recursive: true });
      disk.writeFileSync(helper, UNITY_DISPLAY_HELPER, 'utf8');
    } catch (e) {
      return Promise.resolve({ error: `could not write ${helper} (${String(e)})` });
    }
    return startPrivateDisplay(helper, server, process.env);
  }

  /** This run's own copy of the game's PlayerPrefs folder, seeded from the user's, so two
   *  agents testing the same game never share settings and a run's changes stay in its
   *  results. Best-effort: no project settings, no overlay. */
  private privatePlayerPrefs(home: string, project: string, resultsDir: string): Array<{ src: string; dst: string }> {
    try {
      const dst = playerPrefsDir(home, disk.readFileSync(join(project, 'ProjectSettings', 'ProjectSettings.asset'), 'utf8'));
      if (!dst) return [];
      const src = join(resultsDir, 'player-prefs');
      disk.mkdirSync(src, { recursive: true });
      disk.mkdirSync(dst, { recursive: true });
      if (disk.existsSync(join(dst, 'prefs'))) disk.copyFileSync(join(dst, 'prefs'), join(src, 'prefs'));
      return [{ src, dst }];
    } catch { return []; }
  }

  private runOnDisplay(
    bwrap: string, project: string, resultsDir: string, command: string[],
    env: Record<string, string>, timeoutSec: number, x11Socket: string, assetMounts: AssetMount[] = [],
    onSpawn?: (pgid: number) => void
  ): Promise<Omit<UnityResult, 'logPath' | 'outputs'>> {
    const home = this.deps.home ?? homedir();
    const userDirs = unityUserDirs(home, this.deps.narrowCache ?? true);
    for (const d of userDirs) disk.mkdirSync(d, { recursive: true });
    const overlays = [...this.privatePlayerPrefs(home, project, resultsDir), ...assetMounts];
    const argv = bwrapArgv({
      project,
      resultsDir,
      userDirs,
      gpuNodes: GPU_NODES.filter((d) => disk.existsSync(d)),
      x11Socket: disk.existsSync(x11Socket) ? x11Socket : null,
      unshareNet: this.deps.unshareNet ?? true,
      ...audioMounts(env.XDG_RUNTIME_DIR),
      overlays,
      command
    });
    const started = this.now();
    const consoleFd = disk.openSync(join(resultsDir, 'console.log'), 'a');
    const unitName = `unity-broker-${++this.scopeSeq}-${started.toString(36)}.scope`;
    const activeGaming = this.gamingMode || (this.deps.gamingMode?.() ?? false);
    const io = this.deps.io ?? realBrokerIo;
    return new Promise((done) => {
      let timedOut = false;
      let child: ReturnType<typeof spawn>;
      const run = (this.deps.wrapUnityScope ?? inUnityScope)(unitName, activeGaming, bwrap, argv);
      try {
        child = io.spawn(run.file, run.args, { detached: true, stdio: ['ignore', consoleFd, consoleFd], env });
      } catch (e) {
        disk.closeSync(consoleFd);
        done({ ok: false, exitCode: null, reason: `could not start bwrap (${String(e)})`, durationSec: 0 });
        return;
      }
      if (run.scoped) {
        this.activeScopes.add(unitName);
        updateRunOwner(resultsDir, { scopeUnit: unitName });
      }
      if (child.pid) onSpawn?.(child.pid);
      const killGroup = (sig: NodeJS.Signals): void => {
        try { if (child.pid) io.killGroup(child.pid, sig); } catch { /* already gone */ }
      };
      let hardKill: ReturnType<typeof setTimeout> | null = null;
      let stalledMin: number | null = null;
      let hungMin: number | null = null;
      let stalledNote = '';
      let cancelled = false;
      this.runCancels.set(project, () => {
        if (cancelled || timedOut || stalledMin !== null || hungMin !== null) return;
        cancelled = true;
        killGroup('SIGTERM');
        hardKill = io.setTimeout(() => killGroup('SIGKILL'), (this.deps.killGraceSec ?? UNITY_KILL_GRACE_DEFAULT_SEC) * 1000);
      });
      const stallWatch = io.setInterval(() => {
        if (timedOut || stalledMin !== null || hungMin !== null || cancelled) return;
        const { minutes: min, loading } = effectiveStallMinutes(this.deps.stallMinutes?.(), command.includes('-runTests'), join(resultsDir, 'unity.log'), this.deps.loadStallMinutes?.(), runScanKey(this.runInfo.get(project)?.id ?? '', started));
        const hung = hungMinutesFor(this.deps.hungAfterWorkMinutes?.());
        const quiet = runQuietVerdict(resultsDir, project, started, this.deps.stallNow?.() ?? this.now(), hung, min);
        if (quiet === 'hung') hungMin = hung;
        else if (quiet === 'stall') {
          stalledMin = min;
          if (loading) stalledNote = loadStallNote(join(resultsDir, 'unity.log'));
        } else return;
        killGroup('SIGTERM');
        hardKill = io.setTimeout(() => killGroup('SIGKILL'), (this.deps.killGraceSec ?? UNITY_KILL_GRACE_DEFAULT_SEC) * 1000);
      }, this.deps.stallCheckMs?.() ?? 30_000);
      const timer = io.setTimeout(() => {
        timedOut = true;
        killGroup('SIGTERM');
        hardKill = io.setTimeout(() => killGroup('SIGKILL'), (this.deps.killGraceSec ?? UNITY_KILL_GRACE_DEFAULT_SEC) * 1000);
      }, timeoutSec * 1000);
      const settle = (code: number | null, signal: NodeJS.Signals | null, err?: Error): void => {
        if (run.scoped) this.activeScopes.delete(unitName);
        this.runCancels.delete(project);
        io.clearTimeout(timer);
        io.clearInterval(stallWatch);
        if (hardKill) io.clearTimeout(hardKill);
        // Anything left in the group (a stray helper) goes with the run.
        killGroup('SIGKILL');
        // A killed Unity cannot release its own lock; this run's group is dead and the project is serialized, so the file is stale.
        if (timedOut || stalledMin !== null || hungMin !== null || cancelled) clearStaleUnityLock(project, []);
        try { disk.closeSync(consoleFd); } catch { /* closed */ }
        const durationSec = Math.round((this.now() - started) / 100) / 10;
        // Card 563: a hang-kill after a clean batchmode exit is a success; the kill is only a note.
        const hungClean = hungMin !== null && !err && !timedOut && stalledMin === null && !cancelled
          && unityCleanBatchmodeExit(readLogTail(join(resultsDir, 'unity.log')));
        const reason = err ? `bwrap failed to start (${err.message})`
          : hungClean ? hungCleanNote(hungMin as number)
          : hungMin !== null ? hungAfterWorkReason(hungMin)
          : stalledMin !== null ? `stalled: no progress (unity.log, console.log or Library) for ${stalledMin} minutes${stalledNote}; the process group was killed`
          : timedOut ? `timed out after ${timeoutSec}s; the process group was killed`
          : cancelled ? 'cancelled by its requester; the process group was killed'
          : code !== 0 ? (signal ? `Unity was killed by ${signal}` : `Unity exited with code ${code}; see unity.log`)
          : undefined;
        done({ ok: hungClean || (!err && !timedOut && stalledMin === null && hungMin === null && !cancelled && code === 0), exitCode: code, ...(reason ? { reason } : {}), ...(hungMin !== null && !err && !hungClean ? { outputKept: true } : {}), durationSec });
      };
      child.once('error', (e) => settle(null, null, e));
      child.once('exit', (code, signal) => settle(code, signal));
    });
  }

  /** Writes result.json, archives the request, tells the agent and logs the run. */
  private finish(
    agentId: string, reqId: string, requestPath: string, resultsDir: string | null,
    agentDir: string, result: UnityResult, detail?: string
  ): HandleOutcome {
    const dir = resultsDir ?? this.freshResultsDir(this.resultsBase(agentDir, agentId), reqId);
    disk.mkdirSync(dir, { recursive: true });
    result.outputs = listOutputs(dir);
    const resultPath = join(dir, 'result.json');
    disk.writeFileSync(resultPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
    const cardId = requestCardId(requestPath);
    archive(requestPath, join(agentDir, 'unity-requests', result.ok ? '.done' : '.failed'));
    this.deps.log({
      kind: 'unity-run', agentId, reqId, ok: result.ok, exitCode: result.exitCode,
      reason: result.reason ?? null, durationSec: result.durationSec, resultPath
    });
    const head = result.ok ? 'finished' : result.outputKept ? 'hung after work; output kept' : 'failed';
    const outcome = cardId ? this.reportToCard(agentId, cardId, reqId, resultPath, result) : { carded: false, line: '' };
    if (outcome.carded) return { status: 'done', resultPath, result };
    const cardLine = outcome.line;
    const body = [
      result.outputKept ? `Unity request ${reqId} ${result.reason ?? head}. Its work finished; the outputs are in ${dir}`
        : `Unity request ${reqId} ${head}${result.reason ? `: ${result.reason}` : ''}.`,
      cardLine,
      result.environment ? 'Sandbox environment failure, not a problem in your code: report it to the Boss; do not resubmit the same request.' : '',
      detail ?? '',
      `Result: ${resultPath}`,
      result.logPath ? `Log: ${result.logPath}` : '',
      unityOutputsLine(dir, result.outputs, resultPath)
    ].filter(Boolean).join('\n');
    try { this.deps.notify(agentId, `[unity] ${reqId} ${head}`, body); } catch (e) { console.error('[unity] notify failed:', e); }
    return { status: 'done', resultPath, result };
  }

  /** Card 2493: a finished run reports to the card it holds. The result becomes a jobResults entry; the last
   *  pending job of the card moves it to todo, which starts a fresh session (2478). carded is false when the card
   *  could not take it (done, someone else's, held for a reason of its own): the worker then gets the mail, and a
   *  card left blocked is put on the watch that tells the Boss after UNITY_RESULT_BOSS_NOTICE_MIN_DEFAULT minutes. */
  private reportToCard(agentId: string, cardId: string, reqId: string, resultPath: string, result: UnityResult): { carded: boolean; line: string } {
    const card = this.deps.card?.(cardId) ?? null;
    // Card 564: the worker's own restart park holds the card (assignee '') while the run is in flight; the hive ends the park.
    const restartParked = Boolean(card) && !card!.assignee && card!.releasedBy === agentId && (card!.workerWait as { kind?: string } | undefined)?.kind === 'restart';
    if (!card || (card.assignee !== agentId && !restartParked)) return { carded: false, line: '' };
    const refusal = restartParked ? null : cardResumeRefusal(card, agentId);
    const held = restartParked || Boolean(card.unityBroker) || card.openBrokerRequest === true;
    if (refusal === null && held && this.deps.jobResult) {
      const move = !unityWaitingCardIds(this.deps.hiveRoot(), agentId).has(cardId);
      const entry: JobResult = {
        id: reqId, kind: 'unity', ok: result.ok,
        summary: result.outputKept ? `Unity request ${reqId} ${result.reason ?? 'hung after work; output kept'}. Its work finished; the outputs are in ${dirname(resultPath)}`
          : `Unity request ${reqId} ${result.ok ? 'finished' : 'failed'}${result.reason ? `: ${result.reason}` : ''}${result.environment ? ' (sandbox environment failure, not your code: report it to the Boss, do not resubmit)' : ''}`,
        logPath: result.logPath, resultPath, durationSec: result.durationSec, at: new Date(this.now()).toISOString()
      };
      const out = this.deps.jobResult(agentId, cardId, entry, move);
      this.deps.log({ kind: 'job-result-to-card', agentId, cardId, reqId, jobKind: 'unity', ok: result.ok, outcome: out });
      if (out !== 'not-applied') return { carded: true, line: '' };
      if (restartParked) return { carded: false, line: '' };
    }
    if (!held) {
      this.deps.log({ kind: 'unity-card-not-resumed', agentId, cardId, reqId, reason: 'the card holds no Unity wait' });
      return { carded: false, line: '' };
    }
    const w: ResultWatch = { agentId, reqId, resultPath, dueMs: this.now() + UNITY_RESULT_BOSS_NOTICE_MIN_DEFAULT * MS_PER_MIN };
    const superseded = this.resultWatch.get(cardId);
    if (superseded) this.settleResultWatch(cardId, superseded);
    this.resultWatch.set(cardId, w);
    writeResultWatch(cardId, w, false);
    const kept = result.outputKept ? ` The run hung after its work; its outputs are in ${dirname(resultPath)}.` : '';
    return { carded: false, line: `Card ${cardId} is still blocked${refusal ? `: ${refusal}` : ''}.${kept} The Boss hears if it stays blocked.` };
  }

  /** Marks a card's Boss notice settled in its run's folder, so a restart does not report it again. */
  private settleResultWatch(cardId: string, w: ResultWatch): void {
    writeResultWatch(cardId, w, true);
  }

  /** Reads back the Boss notices still owed by runs finished before this Camp started. Runs once, on the first tick. */
  private restoreResultWatchesOnce(): void {
    if (this.watchesRestored) return;
    const root = this.deps.hiveRoot();
    if (!root) return;
    let ids: string[] = [];
    try { ids = disk.readdirSync(join(root, 'agents')); } catch { return; }
    this.watchesRestored = true;
    for (const id of ids) {
      const agentDir = join(root, 'agents', id);
      const bases = new Set([unityResultsBase(agentDir, id, this.deps.resultsRoot?.(), false), join(agentDir, 'unity-results')]);
      for (const base of bases) {
        let runs: string[] = [];
        try { runs = disk.readdirSync(base); } catch { continue; }
        for (const run of runs) {
          const m = readJsonOrNull(join(base, run, RESULT_WATCH_FILE));
          if (!m || m.notified !== false || typeof m.cardId !== 'string' || typeof m.dueMs !== 'number') continue;
          if (typeof m.agentId !== 'string' || typeof m.reqId !== 'string' || typeof m.resultPath !== 'string') continue;
          const held = this.resultWatch.get(m.cardId);
          if (held && held.dueMs >= m.dueMs) continue; // two unsettled runs for one card: the latest run wins
          this.resultWatch.set(m.cardId, { agentId: m.agentId, reqId: m.reqId, resultPath: m.resultPath, dueMs: m.dueMs });
        }
      }
    }
  }

  /** The last non-empty note line of a card, whatever shape its notes take. */
  private lastNoteLine(notes: unknown): string {
    const text = typeof notes === 'string' ? notes : Array.isArray(notes) ? notes.join('\n') : '';
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    return lines.length ? lines[lines.length - 1] : '';
  }

  /** Once per start: a blocked card whose last note names Unity and has no recorded wait (blocked under the old note
   *  heuristic) gets unityBroker recorded when its assignee's run naming it is queued or running, so the finished run
   *  still resumes it. Runs that finished while Camp was down are not covered; their still-blocked card reaches the Boss notice. */
  private migrateLegacyWaitsOnce(): void {
    if (this.legacyMigrated) return;
    const root = this.deps.hiveRoot();
    if (!root || !this.deps.card || !this.deps.recordUnityWait) return;
    this.legacyMigrated = true;
    let ids: string[] = [];
    try { ids = disk.readdirSync(join(root, 'agents')); } catch { return; }
    for (const agentId of ids) {
      for (const cardId of unityWaitingCardIds(root, agentId)) {
        const card = this.deps.card(cardId);
        if (!card || card.assignee !== agentId || card.status !== 'blocked' || card.unityBroker || card.openBrokerRequest === true) continue;
        if (!/\bunity\b/i.test(this.lastNoteLine(card.notes))) continue;
        if (this.deps.recordUnityWait(cardId)) this.deps.log({ kind: 'unity-legacy-wait-recorded', agentId, cardId });
      }
    }
  }

  /** Tells the Boss about each watched card still blocked once its window after the result has passed. */
  private noticeStillBlocked(): void {
    this.restoreResultWatchesOnce();
    this.migrateLegacyWaitsOnce();
    const now = this.now();
    for (const [cardId, w] of [...this.resultWatch]) {
      if (now < w.dueMs) continue;
      this.resultWatch.delete(cardId);
      const onDisk = readJsonOrNull(join(dirname(w.resultPath), RESULT_WATCH_FILE));
      if (onDisk && onDisk.notified === true) continue; // another broker over the same hive already reported it
      this.settleResultWatch(cardId, w);
      const watched = this.deps.card?.(cardId);
      if (!watched || (watched.status !== 'blocked' && !isCardBlocked(watched, []))) continue;
      this.deps.log({ kind: 'unity-card-still-blocked', agentId: w.agentId, cardId, reqId: w.reqId });
      const body = `Card ${cardId} is still blocked ${UNITY_RESULT_BOSS_NOTICE_MIN_DEFAULT} min after the Unity request ${w.reqId} from ${w.agentId} finished (result ${w.resultPath}). The worker cannot resume it on its own: check the card.`;
      try { this.deps.notify('boss', `[unity] ${cardId} still blocked after its result`, body); } catch (e) { console.error('[unity] notify failed:', e); }
    }
  }

  /** A results folder no earlier run used: a reused request id gets a suffix, never a
   *  folder that already holds someone's outputs. */
  private freshResultsDir(resultsBase: string, reqId: string): string {
    const base = join(resultsBase, reqId);
    if (!disk.existsSync(base)) return base;
    for (let n = 2; ; n++) {
      const next = `${base}-${n}`;
      if (!disk.existsSync(next)) return next;
    }
  }

  private resultsBase(agentDir: string, agentId: string): string {
    return unityResultsBase(agentDir, agentId, this.deps.resultsRoot?.());
  }

  /** Writes result.json atomically for a preflight run, archives the request, and logs the run (no inbox mail). */
  private finishPreflight(
    reqId: string, requestPath: string, resultsDir: string | null,
    preflightDir: string, result: UnityResult
  ): HandleOutcome {
    const dir = resultsDir ?? this.freshResultsDir(join(preflightDir, 'results'), reqId);
    disk.mkdirSync(dir, { recursive: true });
    result.outputs = listOutputs(dir);
    const resultPath = join(dir, 'result.json');
    const tmpPath = `${resultPath}.tmp.${process.pid}`;
    disk.writeFileSync(tmpPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
    disk.renameSync(tmpPath, resultPath);
    archive(requestPath, join(preflightDir, 'requests', result.ok ? '.done' : '.failed'));
    this.deps.log({
      kind: 'unity-preflight-run', reqId, ok: result.ok, exitCode: result.exitCode,
      reason: result.reason ?? null, durationSec: result.durationSec, resultPath
    });
    return { status: 'done', resultPath, result };
  }

  /** Kills the Unity runs of this hive that no live Camp owns (a first tick means none are ours). Scope and
   *  ownership are decided before any kill: another hive's run, another live Camp's run and a run for an
   *  agent this hive does not have are all left alone. */
  private reapOrphans(root: string): Map<string, OrphanRun> {
    const found = new Map<string, OrphanRun>();
    for (const o of listOrphanRuns()) {
      if (o.agentId === 'unity-preflight') {
        if (!isInside(resolve(o.resultsDir), resolve(join(realHiveRoot(root), 'unity-preflight', 'results')))) continue;
      } else {
        const agentDir = join(root, 'agents', o.agentId);
        if (!this.deps.agent(o.agentId) && !disk.existsSync(agentDir)) continue;
        if (!isInside(resolve(o.resultsDir), resolve(this.resultsBase(agentDir, o.agentId)))) continue;
      }
      if (ownedByOtherLiveCamp(o.resultsDir)) continue;
      if (this.adopt(root, o)) continue;
      try { (this.deps.killGroup ?? ((g: number) => os_.kill(-g, 'SIGKILL')))(o.pgid); } catch { /* already gone */ }
      found.set(`${o.agentId}/${o.reqId}`, o);
      this.deps.log({ kind: 'unity-orphan-reaped', agentId: o.agentId, reqId: o.reqId, pgid: o.pgid });
    }
    return found;
  }

  /** A reaped orphan with no request record left in .running still owes its requester a result and a mail. */
  private finishUnrecordedOrphans(root: string, orphaned: Map<string, OrphanRun>): void {
    for (const o of orphaned.values()) {
      const logPath = disk.existsSync(join(o.resultsDir, 'unity.log')) ? join(o.resultsDir, 'unity.log') : null;
      if (o.agentId === 'unity-preflight') {
        const preflightDir = join(root, 'unity-preflight');
        this.finishPreflight(o.reqId, join(preflightDir, 'requests', '.running', `${o.reqId}.json`), o.resultsDir, preflightDir, {
          ok: false, exitCode: null, reason: ORPHAN_REASON, durationSec: 0, logPath, outputs: []
        });
        continue;
      }
      const agentDir = join(root, 'agents', o.agentId);
      this.finish(o.agentId, o.reqId, join(agentDir, 'unity-requests', '.running', `${o.reqId}.json`), o.resultsDir, agentDir, {
        ok: false, exitCode: null, reason: ORPHAN_REASON, durationSec: 0, logPath, outputs: []
      });
    }
  }

  /** A preflight request still in .running when the harness starts belonged to a run that died with the previous process. */
  private recoverInterruptedPreflight(root: string, orphaned: Map<string, OrphanRun> = new Map()): void {
    const preflightDir = join(root, 'unity-preflight');
    const runningDir = join(preflightDir, 'requests', '.running');
    let files: string[] = [];
    try { files = disk.readdirSync(runningDir).filter((f) => f.endsWith('.json')); } catch { return; }
    const resultsBase = join(preflightDir, 'results');
    for (const f of files) {
      const reqId = f.replace(/\.json$/i, '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '') || 'request';
      const dir = join(resultsBase, reqId);
      const existing = disk.existsSync(join(dir, 'result.json'));
      if (this.adopted.has(`unity-preflight/${reqId}`)) continue;
      const reaped = orphaned.get(`unity-preflight/${reqId}`);
      if (reaped) orphaned.delete(`unity-preflight/${reqId}`);
      const logPath = disk.existsSync(join(dir, 'unity.log')) ? join(dir, 'unity.log') : null;
      const owner = !reaped && !existing ? adoptableOwner(readJsonOrNull(join(dir, 'owner.json'))) : null;
      const tail = owner && logPath ? readLogTail(logPath) : '';
      if (owner && unityLogExitCode(tail) !== null) {
        // It ended between the old Camp's exit and this boot: its log still has the real result.
        const req = readJsonOrNull(join(runningDir, f)) as { args?: unknown } | null;
        const args = Array.isArray(req?.args) ? req.args.filter((a): a is string => typeof a === 'string') : undefined;
        this.finishPreflight(reqId, join(runningDir, f), dir, preflightDir, {
          ...adoptedExitResult(tail, args, dir), adopted: true, durationSec: 0, logPath, outputs: []
        });
        continue;
      }
      this.finishPreflight(reqId, join(runningDir, f), existing ? this.freshResultsDir(resultsBase, reqId) : dir, preflightDir, {
        ok: false, exitCode: null, reason: reaped ? ORPHAN_REASON : 'Camp restarted while this run was in flight; resubmit',
        durationSec: 0, logPath: disk.existsSync(join(dir, 'unity.log')) ? join(dir, 'unity.log') : null, outputs: []
      });
    }
  }

  /** Takes over a run the Camp before a restart started: its owner.json names its start, timeout and
   *  project, and its request is still in .running. False leaves it to be reaped (an older run). */
  private adopt(root: string, o: OrphanRun): boolean {
    const run = adoptableOwner(readJsonOrNull(join(o.resultsDir, 'owner.json')));
    if (!run) return false;
    const preflight = o.agentId === 'unity-preflight';
    const agentDir = preflight ? join(root, 'unity-preflight') : join(root, 'agents', o.agentId);
    const requestPath = preflight
      ? join(agentDir, 'requests', '.running', `${o.reqId}.json`)
      : join(agentDir, 'unity-requests', '.running', `${o.reqId}.json`);
    if (!disk.existsSync(requestPath)) return false;
    const id = `${o.agentId}/${o.reqId}`;
    const req = readJsonOrNull(requestPath) as { args?: unknown } | null;
    const args = Array.isArray(req?.args) ? req.args.filter((a): a is string => typeof a === 'string') : undefined;
    const extra = extraOwner(readJsonOrNull(join(o.resultsDir, 'owner.json')));
    this.adopted.set(id, { ...o, ...run, ...extra, agentDir, requestPath, ...(args ? { args } : {}), stopping: null, hardKillAtMs: null });
    this.running.set(run.project, id);
    this.runInfo.set(run.project, { id, agentId: o.agentId, startedMs: run.startedMs, timeoutSec: run.timeoutSec });
    this.deps.log({ kind: 'unity-run-adopted', agentId: o.agentId, reqId: o.reqId, pgid: o.pgid, project: run.project });
    // The run's scope was bounded by the Camp before the restart: bring it to the mode now in force.
    if (extra.scopeUnit) {
      this.activeScopes.add(extra.scopeUnit);
      this.gamingMode = this.gamingMode || (this.deps.gamingMode?.() ?? false);
      void this.applyScope(extra.scopeUnit, this.gamingMode).catch(() => { /* best-effort */ });
    }
    return true;
  }

  /** Every tick: an adopted run past its timeout or stalled is stopped like a run of ours; one whose
   *  process group is gone gets its result from unity.log. */
  private checkAdopted(): void {
    const now = this.now();
    for (const [id, run] of this.adopted) {
      if (groupAlive(run.pgid) && groupRunsLog(run.pgid, run.resultsDir)) {
        if (run.stopping) {
          if (run.hardKillAtMs !== null && now >= run.hardKillAtMs) signalGroup(run.pgid, 'SIGKILL');
          continue;
        }
        const stallLog = join(run.resultsDir, 'unity.log');
        const { minutes: stallMin, loading } = effectiveStallMinutes(this.deps.stallMinutes?.(), !!run.args?.includes('-runTests'), stallLog, this.deps.loadStallMinutes?.(), runScanKey(`${run.agentId}/${run.reqId}`, run.startedMs));
        const hung = hungMinutesFor(this.deps.hungAfterWorkMinutes?.());
        if (now - run.startedMs > run.timeoutSec * 1000) run.stopping = { why: 'timeout' };
        else {
          // The live stall watch's rule (card unity-exit-hang): a shutdown line plus a quiet log is hung after work.
          const quiet = runQuietVerdict(run.resultsDir, run.project, run.startedMs, now, hung, stallMin);
          if (quiet === 'hung') run.stopping = { why: 'hung', minutes: hung };
          else if (quiet === 'stall') run.stopping = { why: 'stall', minutes: stallMin, ...(loading ? { note: loadStallNote(stallLog) } : {}) };
        }
        if (run.stopping) {
          signalGroup(run.pgid, 'SIGTERM');
          run.hardKillAtMs = now + (this.deps.killGraceSec ?? UNITY_KILL_GRACE_DEFAULT_SEC) * 1000;
        }
        continue;
      }
      this.adopted.delete(id);
      try {
        this.finishAdopted(run, now);
      } catch (e) {
        console.error('[unity] adopted run result failed:', e);
      } finally {
        if (run.scopeUnit) this.activeScopes.delete(run.scopeUnit);
        // Remove only the mount points the run's own Camp created; a folder the checkout had stays.
        try { removeMountPoints(run.createdMounts ?? [], run.mounts ?? []); } catch { /* best-effort */ }
        clearSandboxPidFiles(run.project);
        this.returnHeldWebLibrary(run.project);
        this.running.delete(run.project);
        this.runInfo.delete(run.project);
        dropLoadScan(join(run.resultsDir, 'unity.log'));
      }
    }
  }

  private finishAdopted(run: AdoptedRun, nowMs: number): void {
    const logPath = join(run.resultsDir, 'unity.log');
    const tail = readLogTail(logPath);
    const durationSec = Math.round((nowMs - run.startedMs) / 100) / 10;
    let result: Omit<UnityResult, 'logPath' | 'outputs'>;
    if (run.stopping) {
      const why = run.stopping.why === 'timeout'
        ? `timed out after ${run.timeoutSec}s; the process group was killed`
        : run.stopping.why === 'hung' ? hungAfterWorkReason(run.stopping.minutes)
        : `stalled: no progress (unity.log, console.log or Library) for ${run.stopping.minutes} minutes${run.stopping.note ?? ''}; the process group was killed`;
      const hungMinutes = run.stopping.why === 'hung' ? run.stopping.minutes : null;
      const cleanProblem = hungMinutes !== null && unityCleanBatchmodeExit(tail) ? testRunProblem(run.args, run.resultsDir) : null;
      result = hungMinutes !== null && unityCleanBatchmodeExit(tail)
        ? (cleanProblem
          ? { ok: false, exitCode: 0, reason: cleanProblem + ADOPTED_SUFFIX, durationSec }
          : { ok: true, exitCode: 0, reason: hungCleanNote(hungMinutes) + ADOPTED_SUFFIX, durationSec })
        : { ok: false, exitCode: null, reason: why + ADOPTED_SUFFIX, ...(run.stopping.why === 'hung' ? { outputKept: true } : {}), durationSec };
    } else {
      result = { ...adoptedExitResult(tail, run.args, run.resultsDir), durationSec };
    }
    const full = { ...result, adopted: true, logPath: disk.existsSync(logPath) ? logPath : null, outputs: [] };
    if (run.agentId === 'unity-preflight') this.finishPreflight(run.reqId, run.requestPath, run.resultsDir, run.agentDir, full);
    else this.finish(run.agentId, run.reqId, run.requestPath, run.resultsDir, run.agentDir, full);
  }

  /** A request still in .running when the harness starts whose run this broker did not adopt: it was
   *  reaped as an orphan, or it ended while no Camp was running (then unity.log holds its exit code). */
  private recoverInterrupted(root: string, agentId: string, orphaned: Map<string, OrphanRun> = new Map()): void {
    const runningDir = join(root, 'agents', agentId, 'unity-requests', '.running');
    let files: string[] = [];
    try { files = disk.readdirSync(runningDir).filter((f) => f.endsWith('.json')); } catch { return; }
    const agentDir = join(root, 'agents', agentId);
    const resultsBase = this.resultsBase(agentDir, agentId);
    for (const f of files) {
      const reqId = f.replace(/\.json$/i, '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '') || 'request';
      const dir = join(resultsBase, reqId);
      const existing = disk.existsSync(join(dir, 'result.json'));
      if (this.adopted.has(`${agentId}/${reqId}`)) continue;
      const reaped = orphaned.get(`${agentId}/${reqId}`);
      if (reaped) orphaned.delete(`${agentId}/${reqId}`);
      const logPath = disk.existsSync(join(dir, 'unity.log')) ? join(dir, 'unity.log') : null;
      const owner = !reaped && !existing ? adoptableOwner(readJsonOrNull(join(dir, 'owner.json'))) : null;
      const tail = owner && logPath ? readLogTail(logPath) : '';
      if (owner && unityLogExitCode(tail) !== null) {
        // It ended between the old Camp's exit and this boot: its log still has the real result.
        const req = readJsonOrNull(join(runningDir, f)) as { args?: unknown } | null;
        const args = Array.isArray(req?.args) ? req.args.filter((a): a is string => typeof a === 'string') : undefined;
        this.finish(agentId, reqId, join(runningDir, f), dir, agentDir, {
          ...adoptedExitResult(tail, args, dir), adopted: true, durationSec: 0, logPath, outputs: []
        });
        continue;
      }
      this.finish(agentId, reqId, join(runningDir, f), existing ? this.freshResultsDir(resultsBase, reqId) : dir, agentDir, {
        ok: false, exitCode: null, reason: reaped ? ORPHAN_REASON : 'Camp restarted while this run was in flight; resubmit',
        durationSec: 0, logPath, outputs: []
      });
    }
  }
}

function signalGroup(pgid: number, sig: NodeJS.Signals): void {
  try { os_.kill(-pgid, sig); } catch { /* already gone */ }
}

/** An adopted run's result from its unity.log: the exit code Unity reported, and the cause the log
 *  names when it failed. Every failure says the run was adopted. */
function adoptedExitResult(tail: string, args: string[] | undefined, resultsDir: string): { ok: boolean; exitCode: number | null; reason?: string; environment?: boolean } {
  const exitCode = unityLogExitCode(tail);
  if (exitCode === 0) {
    const problem = testRunProblem(args, resultsDir);
    return problem ? { ok: false, exitCode, reason: problem + ADOPTED_SUFFIX } : { ok: true, exitCode };
  }
  const cause = unityLogProblem(tail, exitCode);
  if (cause) return { ok: false, exitCode, reason: cause.reason + ADOPTED_SUFFIX, ...(cause.environment ? { environment: true } : {}) };
  if (exitCode === UNITY_TESTS_FAILED_EXIT && TESTS_FAILED_LINE.test(tail)) {
    const failed = testFailureReason(args, resultsDir);
    if (failed) return { ok: false, exitCode, reason: failed + ADOPTED_SUFFIX };
  }
  const plain = exitCode === null ? 'Unity exited with no exit code in unity.log' : `Unity exited with code ${exitCode}; see unity.log`;
  return { ok: false, exitCode, reason: plain + ADOPTED_SUFFIX };
}

const ORPHAN_REASON = 'orphaned by a Camp restart: its Unity process kept running with no broker, so its process group was killed; resubmit the request';

function bindTargetsSwapped(project: string, resultsDir: string, resultsBase: string): string | null {
  try {
    if (disk.realpathSync(project) !== project) return `project ${project} changed after it was checked`;
    if (disk.lstatSync(resultsDir).isSymbolicLink() || !isInside(disk.realpathSync(resultsDir), disk.realpathSync(resultsBase))) {
      return `results folder ${resultsDir} is not a plain folder inside ${resultsBase}`;
    }
    return null;
  } catch (e) {
    return `could not check the bind targets (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** The notice's outputs line, '' when there are none. Up to UNITY_NOTICE_OUTPUTS_SHOWN outputs are named
 *  as before; past that, top-level files are named, each folder of several files becomes
 *  `name/ (N files)`, and the line points at result.json, which still lists every file. */
export function unityOutputsLine(dir: string, outputs: readonly string[], resultPath: string): string {
  if (!outputs.length) return '';
  if (outputs.length <= UNITY_NOTICE_OUTPUTS_SHOWN) return `Outputs (${dir}): ${outputs.join(', ')}`;
  const folders = new Map<string, string[]>();
  const order: Array<{ file: string } | { folder: string }> = [];
  for (const o of outputs) {
    const slash = o.indexOf('/');
    if (slash < 0) { order.push({ file: o }); continue; }
    const top = o.slice(0, slash);
    const list = folders.get(top);
    if (list) { list.push(o); continue; }
    folders.set(top, [o]);
    order.push({ folder: top });
  }
  const named = order.map((e) => {
    if ('file' in e) return e.file;
    const list = folders.get(e.folder) ?? [];
    return list.length === 1 ? list[0] : `${e.folder}/ (${list.length} files)`;
  });
  const more = named.length - UNITY_NOTICE_OUTPUTS_SHOWN;
  return `Outputs (${dir}, ${outputs.length} files; the full list is "outputs" in ${resultPath}): `
    + named.slice(0, UNITY_NOTICE_OUTPUTS_SHOWN).join(', ') + (more > 0 ? `, and ${more} more` : '');
}

function listOutputs(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, prefix: string): void => {
    let names: string[] = [];
    try { names = disk.readdirSync(d).sort(); } catch { return; }
    for (const n of names) {
      const full = join(d, n);
      const rel = prefix ? `${prefix}/${n}` : n;
      try {
        if (disk.statSync(full).isDirectory()) walk(full, rel);
        else if (!(prefix === '' && HARNESS_FILES.has(n))) out.push(rel);
      } catch { /* vanished */ }
    }
  };
  walk(dir, '');
  return out;
}

function archive(filePath: string, dir: string): void {
  if (!disk.existsSync(filePath)) return;
  try {
    disk.mkdirSync(dir, { recursive: true });
    disk.renameSync(filePath, join(dir, basename(filePath)));
  } catch (e) {
    // A request that cannot be moved must not be run again on the next tick.
    try { disk.unlinkSync(filePath); } catch { /* gone */ }
    console.error('[unity] archive failed:', e);
  }
}
