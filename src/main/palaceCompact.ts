import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

/** Skip compaction below this size: nothing to win, and VACUUM rewrites the whole file. */
export const COMPACT_MIN_BYTES = 100 * 1024 * 1024;
/** One compaction a day at most; the FTS index regrows slowly. */
export const COMPACT_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** A VACUUM of a 200 MB file takes seconds; this only stops a hung child. */
export const COMPACT_TIMEOUT_MS = 10 * 60 * 1000;
const FTS_TABLE = 'embedding_fulltext_search';

export interface CompactResult { ran: boolean; before: number; after: number }

/** Runs in a child python process: an in-process synchronous SQLite call would freeze Camp's main thread. */
const COMPACT_SCRIPT = `
import sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=5)
if db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
    sys.exit(2)
db.execute("INSERT INTO ${FTS_TABLE}(${FTS_TABLE}) VALUES('optimize')")
db.commit()
db.execute('VACUUM')
db.close()
`;

function runChild(python: string, file: string, onSpawn?: (c: ChildProcess) => void): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(python, ['-c', COMPACT_SCRIPT, file], { stdio: 'ignore', detached: true });
      onSpawn?.(child);
      // Own timer: spawn's `timeout` option stays armed after a failed spawn and holds the process open.
      const timer = setTimeout(() => child.kill(), COMPACT_TIMEOUT_MS);
      const done = (ok: boolean): void => { clearTimeout(timer); resolve(ok); };
      child.on('error', () => done(false));
      child.on('close', (code) => done(code === 0));
    } catch { resolve(false); }
  });
}

/**
 * Shrink chroma.sqlite3: merge the FTS5 segments ('optimize') then VACUUM. Repeated re-mines
 * leave the FTS index ~2x its live size (157 MB -> 114 MB measured on the live palace, same
 * 5 benchmark queries). Runs in a child process so Camp's main thread never blocks; the caller
 * awaits it while holding the mine lock and must have checked no mempalace CLI runs.
 * Best effort: any failure returns ran:false and leaves the file as SQLite left it (both steps
 * are transactional).
 */
export async function compactPalace(palaceDir: string, minBytes = COMPACT_MIN_BYTES, python = 'python3', onSpawn?: (c: ChildProcess) => void): Promise<CompactResult> {
  const file = join(palaceDir, 'chroma.sqlite3');
  if (!existsSync(file)) return { ran: false, before: 0, after: 0 };
  const before = statSync(file).size;
  if (before < minBytes) return { ran: false, before, after: before };
  if (!(await runChild(python, file, onSpawn))) return { ran: false, before, after: before };
  return { ran: true, before, after: statSync(file).size };
}

/**
 * True when a compaction attempted at `lastMs` no longer holds back one at `nowMs`: a full
 * interval has passed, or `lastMs` lies in the future (the clock rolled back), which would
 * otherwise keep the gate shut until the clock caught up.
 */
export function compactIntervalElapsed(nowMs: number, lastMs: number): boolean {
  return lastMs > nowMs || nowMs - lastMs >= COMPACT_INTERVAL_MS;
}

/** Camp's own record of the last successful compaction, beside the palace (never inside it). */
export const COMPACT_RECORD_FILE = 'palace-compact.json';

/** Last recorded compaction time; 0 when the record is missing or corrupt. */
export function readLastCompactMs(home: string): number {
  try {
    const t = JSON.parse(readFileSync(join(home, COMPACT_RECORD_FILE), 'utf8'))?.lastCompactMs;
    return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : 0;
  } catch { return 0; }
}

/**
 * Compacts at most once per COMPACT_INTERVAL_MS across Camp launches: the time of the last
 * successful run is persisted at `home`. A missing, corrupt or future-dated record counts as due and is
 * rewritten by the next successful run. Returns null when not due.
 */
export async function compactPalaceIfDue(
  home: string, nowMs: number, compact: (palaceDir: string) => Promise<CompactResult> = compactPalace,
  onSpawn?: (c: ChildProcess) => void
): Promise<CompactResult | null> {
  // A record dated after now (clock rolled back) counts as due, so the run rewrites it.
  if (!compactIntervalElapsed(nowMs, readLastCompactMs(home))) return null;
  const r = compact === compactPalace
    ? await compactPalace(join(home, 'palace'), undefined, undefined, onSpawn)
    : await compact(join(home, 'palace'));
  if (r.ran) {
    try { writeFileSync(join(home, COMPACT_RECORD_FILE), JSON.stringify({ lastCompactMs: nowMs })); } catch { /* best effort */ }
  }
  // Per-day size history: one row per due attempt, ran or not.
  try {
    appendFileSync(join(home, 'hive', 'log.jsonl'),
      JSON.stringify({ ts: nowMs, kind: 'palace-compact', ran: r.ran, beforeBytes: r.before, afterBytes: r.after }) + '\n');
  } catch { /* best effort */ }
  return r;
}
