import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  finish(): { leaks: string[]; realLeaks: string[] };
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
    env: held ? { CAMP_SUITE_TMP_LEDGER: ledger } : {},
    finish() {
      reapRecorded(ledger, dir);
      fs.rmSync(ledger, { force: true });
      const leaks = listing(dir).filter((n) => !TOOL_NOISE.test(n)).sort();
      fs.rmSync(dir, { recursive: true, force: true });
      if (!held) return { leaks: [], realLeaks: [] };
      const own = path.basename(parent);
      const realLeaks = listing(realTmp).filter((n) => !before.has(n) && n !== own && !ignore.includes(n) && CAMP_TMP_PREFIX.test(n)).sort();
      return { leaks, realLeaks };
    }
  };
}

/** A process ended by a signal it cannot catch (SIGKILL from the runner's group kill, a timeout, the OOM killer) never runs the
 *  preload's exit handler. Every folder the preload saw made with mkdtemp is in the ledger, so the run's owner finishes that
 *  cleanup; a folder made without mkdtemp is not in the ledger and is still reported. */
function reapRecorded(ledger: string, dir: string): void {
  let text = '';
  try { text = fs.readFileSync(ledger, 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    if (line && path.dirname(line) === dir) fs.rmSync(line, { recursive: true, force: true });
  }
}

const SHOWN = 8;
const names = (list: string[]): string => `${list.length}: ${list.slice(0, SHOWN).join(', ')}${list.length > SHOWN ? ', ...' : ''}`;
/** The failure line when a test left folders in the per-run TMPDIR (a mkdtemp-less mkdir the preload cannot see), else null. */
export function leakDetail(r: { leaks: string[]; realLeaks: string[] }): string | null {
  return r.leaks.length ? `the suite leaked temp folders (left in the per-run TMPDIR, ${names(r.leaks)})` : null;
}
/** A note, not a failure: new Camp-named entries in the real temp root. Another process (a worker running its own
 *  tests) can make these during the run, so they cannot be pinned on this suite; a test that hardcodes /tmp shows up here. */
export function realLeakNote(r: { leaks: string[]; realLeaks: string[] }): string | null {
  return r.realLeaks.length ? `note: new Camp-named entries in the real temp root during the run, ${names(r.realLeaks)}` : null;
}
