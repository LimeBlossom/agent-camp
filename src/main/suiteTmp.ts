import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { killProcessesOf, type SuiteOrphan } from './suiteOrphans';

/** Preloaded into every test process (node --require) by the suite runners; it removes what a test made with mkdtemp. */
export const SUITE_TMP_PRELOAD = 'test-support/tmp-cleanup.cjs';
/** Names the Camp tests give their temp folders. A new top-level entry with one of these in the real temp root
 *  during a run is a test that bypassed the per-run TMPDIR. */
const CAMP_TMP_PREFIX = /^(md-|camp-|proj-|hive-|rv-)/;

/** Entries the tools around a test make in whatever TMPDIR they are given, which no test owns: Node's compile cache,
 *  Chrome/Electron profile folders, the Claude harness, and Camp's own shared lease and preflight roots, the load-ts transpile cache fallback (their
 *  contents are bounded by their own pruning, and they go with the per-run folder). */
const TOOL_NOISE = /^(node-compile-cache|claude-\d+|\.?com\.google\.Chrome\..*|\.org\.chromium\..*|camp-deps-leases|camp-preflight|md-load-ts-(?:\d+|u))(?:-\d+)?$/;

export interface SuiteTmp {
  /** The per-run TMPDIR for the suite's processes. */
  dir: string;
  /** Extra node args that load the cleanup preload, empty when the worktree does not carry it. */
  nodeArgs: string[];
  /** Env for the suite's processes: names the ledger the preload records its mkdtemp folders in. */
  env: Record<string, string>;
  /** Remove the per-run folder and report what a test left in it or in the real temp root. Both lists are empty
   *  when the worktree has no preload (an older branch), since its tests were never held to this. */
  finish(): SuiteTmpResult;
}

/** `owners` maps a leaked entry to the test file that left it (relative to the worktree); absent when none is known.
 *  `made` maps an entry the preload renamed to the name the test gave it. */
export interface SuiteTmpResult { leaks: string[]; realLeaks: string[]; owners?: Record<string, string>; made?: Record<string, string>; /** Processes of the run that were still alive, now killed. */ orphans?: SuiteOrphan[] }

export interface SuiteLeak { name: string; /** The test file that left it. */ file?: string; /** The name the test gave it, when the preload renamed it. */ made?: string }

/** A test file's temp root when the per-run folder is too deep for a unix socket path: `_<pid in base 36>-XXXXXX` in the
 *  folder SHORT_ROOT_ENV names, or camp-file-XXXXXX in /tmp when that folder is too deep as well (test-support/tmp-cleanup.cjs). */
const SHORT_ROOT_ENV = 'CAMP_SUITE_SHORT_ROOT';
const SHORT_FILE_ROOT = /^_([0-9a-z]{1,5})-[A-Za-z0-9]{6}$/;
const isShortFileRoot = (p: string): boolean => p.startsWith('/tmp/camp-file-') || SHORT_FILE_ROOT.test(path.basename(p));

/** The pid of the test process that made this short file root, or null for any other name. */
export function shortFileRootPid(name: string): number | null {
  const m = SHORT_FILE_ROOT.exec(name);
  return m ? parseInt(m[1]!, 36) : null;
}

const listing = (dir: string): string[] => { try { return fs.readdirSync(dir); } catch { return []; } };

/** A per-run temp folder inside `parent` (a private folder the caller owns), for one suite run in `worktree`. */
export function openSuiteTmp(parent: string, worktree: string, realTmp: string = os.tmpdir(), ignore: readonly string[] = []): SuiteTmp {
  const dir = path.join(parent, 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  const preload = path.join(worktree, SUITE_TMP_PRELOAD);
  const held = fs.existsSync(preload);
  const ledger = path.join(parent, 'tmp-ledger');
  const before = new Set(listing(realTmp));
  return {
    dir,
    nodeArgs: held ? ['--require', preload] : [],
    env: held ? { CAMP_SUITE_TMP_LEDGER: ledger, [SHORT_ROOT_ENV]: process.env[SHORT_ROOT_ENV] ?? realTmp } : {},
    finish() {
      const orphans = killRunProcesses(parent);
      reapRecorded(ledger, dir);
      const owned = readOwners(ledger + OWNERS_SUFFIX, dir, worktree);
      for (const f of [ledger, ledger + OWNERS_SUFFIX]) fs.rmSync(f, { force: true });
      const leaks = listing(dir).filter((n) => !TOOL_NOISE.test(n)).sort();
      fs.rmSync(dir, { recursive: true, force: true });
      const left = orphans.length ? { orphans } : {};
      if (!held) return { leaks: [], realLeaks: [], ...left };
      const own = path.basename(parent);
      const realLeaks = listing(realTmp).filter((n) => !before.has(n) && n !== own && !ignore.includes(n) && CAMP_TMP_PREFIX.test(n)).sort();
      const owners = Object.fromEntries(leaks.flatMap((n) => { const file = owned.get(n)?.file; return file ? [[n, file]] : []; }));
      const made = Object.fromEntries(leaks.flatMap((n) => { const name = owned.get(n)?.name; return name && name !== n ? [[n, name]] : []; }));
      return { leaks, realLeaks, ...(Object.keys(owners).length ? { owners } : {}), ...(Object.keys(made).length ? { made } : {}), ...left };
    }
  };
}

/** Kills what the run of `parent` left running, found by that folder and by the short file roots in its ledger. */
function killRunProcesses(parent: string): SuiteOrphan[] {
  let text = '';
  try { text = fs.readFileSync(path.join(parent, 'tmp-ledger'), 'utf8'); } catch { /* the preload recorded nothing */ }
  return killProcessesOf([parent, ...text.split('\n').filter(isShortFileRoot)]);
}

/** Kills and clears what a run of `parent` left when its own runner died before finish(). */
export function reapDeadRun(parent: string): void {
  killRunProcesses(parent);
  reapRecorded(path.join(parent, 'tmp-ledger'), path.join(parent, 'tmp'));
}

/** The preload appends one {dir, file, name} JSON line per folder it can name an owner for to this file beside the ledger. */
const OWNERS_SUFFIX = '-owners';

/** Leaked entry name to the test file that made it and the name it gave, for entries directly inside the per-run folder. */
function readOwners(file: string, dir: string, worktree: string): Map<string, { file: string; name?: string }> {
  const owners = new Map<string, { file: string; name?: string }>();
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return owners; }
  let root = worktree;
  try { root = fs.realpathSync(worktree); } catch { /* compare against the path as given */ }
  for (const line of text.split('\n')) {
    try {
      const row = JSON.parse(line) as { dir: string; file: string; name?: string };
      if (path.dirname(row.dir) !== dir) continue;
      const real = fs.existsSync(row.file) ? fs.realpathSync(row.file) : row.file;
      owners.set(path.basename(row.dir), { file: path.relative(root, real), name: row.name });
    } catch { /* a blank or torn line names no owner */ }
  }
  return owners;
}

/** A process ended by a signal it cannot catch (SIGKILL from the runner's group kill, a timeout, the OOM killer) never runs the
 *  preload's exit handler. Every folder the preload saw made with mkdtemp is in the ledger, so the run's owner finishes that
 *  cleanup; a folder made without mkdtemp is not in the ledger and is still reported. */
function reapRecorded(ledger: string, dir: string): void {
  let text = '';
  try { text = fs.readFileSync(ledger, 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    if (line && (path.dirname(line) === dir || isShortFileRoot(line))) fs.rmSync(line, { recursive: true, force: true });
  }
}

const SHOWN = 8;
const names = (list: readonly string[]): string => `${list.length}: ${list.slice(0, SHOWN).join(', ')}${list.length > SHOWN ? ', ...' : ''}`;
/** The failure line when a test left folders in the per-run TMPDIR (a mkdtemp-less mkdir the preload cannot see), else null. */
export function leakDetail(r: SuiteTmpResult): string | null {
  return leaksDetail(suiteLeaks(r));
}
export const suiteLeaks = (r: SuiteTmpResult): SuiteLeak[] => r.leaks.map((name) => ({ name, ...(r.owners?.[name] ? { file: r.owners[name] } : {}), ...(r.made?.[name] ? { made: r.made[name] } : {}) }));

/** The parts of a folder name that differ between two runs of the same code: Python's and mktemp's random names, a
 *  mkdtemp suffix (told from a word by its capital) and a pid or timestamp. A name no pattern fits is compared as it
 *  is, so an unknown random name refuses a branch instead of excusing it. */
const PER_RUN_PARTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^tmp[a-z0-9_]{8}$/, 'tmp*'],
  [/^tmp\.[A-Za-z0-9]{10}$/, 'tmp.*'],
  [/([-_.])(?=[a-z0-9]*[A-Z])[A-Za-z0-9]{6}$/, '$1*'],
  [/\d{4,}/g, '#']
];
const leakKind = (leak: SuiteLeak): string => JSON.stringify([leak.file, PER_RUN_PARTS.reduce((name, [part, mark]) => name.replace(part, mark), leak.made ?? leak.name)]);

/** The leaks in `leaks` that `target` does not make, matched one to one: two folders of a kind against the target's one leaves one. */
export function leaksBeyond(leaks: readonly SuiteLeak[], target: readonly SuiteLeak[]): SuiteLeak[] {
  const spare = target.map(leakKind);
  return leaks.filter((leak) => {
    const at = spare.indexOf(leakKind(leak));
    if (at >= 0) spare.splice(at, 1);
    return at < 0;
  });
}
export const leakLabel = (leak: SuiteLeak): string => `${leak.name} (${leak.file ?? 'no test file recorded'})`;
export function leaksDetail(leaks: readonly SuiteLeak[]): string | null {
  return leaks.length ? `the suite leaked temp folders (left in the per-run TMPDIR, ${names(leaks.map(leakLabel))})` : null;
}
/** A note, not a failure: new Camp-named entries in the real temp root. Another process (a worker running its own
 *  tests) can make these during the run, so they cannot be pinned on this suite; a test that hardcodes /tmp shows up here. */
export function realLeakNote(r: { leaks: string[]; realLeaks: string[] }): string | null {
  return r.realLeaks.length ? `note: new Camp-named entries in the real temp root during the run, ${names(r.realLeaks)}` : null;
}
