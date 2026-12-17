import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Card 784: the merge tool and the gate move the same target in the same checkout, from different processes (the MCP server and
 *  Camp main). One writer at a time: a lock file in the repo's common git dir, taken with O_EXCL. Every git call on either side is
 *  synchronous, so the lock is too. A holder that died leaves a file older than MERGE_LOCK_STALE_MS. Removing it is itself guarded
 *  by a second O_EXCL file (<lock>.takeover) and the lock is re-checked under it, so a waiter that saw the old file as stale can never
 *  delete the fresh lock another waiter took in the meantime. */
export const MERGE_LOCK_NAME = 'camp-merge.lock';
export const MERGE_LOCK_WAIT_MS = 60_000;
export const MERGE_LOCK_STALE_MS = 10 * 60_000;

const sleepMs = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export function mergeLockPath(repo: string): string | null {
  const res = spawnSync('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  const dir = res.status === 0 ? res.stdout.trim() : '';
  return dir ? path.join(dir, MERGE_LOCK_NAME) : null;
}

export type Locked<T> = { ok: true; value: T } | { ok: false; error: string };

type LockOpts = { waitMs?: number; staleMs?: number; pause?: (ms: number) => void; beforeTakeover?: () => void };

const isStale = (file: string, staleMs: number): boolean => Date.now() - fs.statSync(file).mtimeMs > staleMs;

/** Remove a stale lock only while holding <file>.takeover, and only if it is still stale under that guard. A takeover guard left by a
 *  process that died inside this few-line window is itself removed once older than staleMs. */
function takeOverStale(file: string, staleMs: number): void {
  const guard = `${file}.takeover`;
  try {
    fs.writeFileSync(guard, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') { try { if (isStale(guard, staleMs)) fs.rmSync(guard, { force: true }); } catch { /* gone */ } }
    return;
  }
  try {
    if (isStale(file, staleMs)) fs.rmSync(file, { force: true });
  } catch { /* gone already */ } finally {
    fs.rmSync(guard, { force: true });
  }
}

export function withRepoMergeLock<T>(repo: string, who: string, run: () => T, o: LockOpts = {}): Locked<T> {
  const file = mergeLockPath(repo);
  // No git dir: nothing for two merges to race on, and the caller's own git calls report the bad repo.
  if (!file) return { ok: true, value: run() };
  const waitMs = o.waitMs ?? MERGE_LOCK_WAIT_MS;
  const staleMs = o.staleMs ?? MERGE_LOCK_STALE_MS;
  const pause = o.pause ?? sleepMs;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify({ who, token, pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return { ok: false, error: `could not take the merge lock ${file}: ${(e as Error).message}; nothing was merged` };
    }
    let holder = '';
    try {
      if (isStale(file, staleMs)) { o.beforeTakeover?.(); takeOverStale(file, staleMs); continue; }
      holder = fs.readFileSync(file, 'utf8');
    } catch { continue; }
    if (Date.now() >= deadline) {
      let held = holder.trim();
      try { held = String((JSON.parse(holder) as { who?: unknown }).who ?? held); } catch { /* the raw text */ }
      return { ok: false, error: `another merge (${held || 'unknown'}) held ${file} for over ${Math.round(waitMs / 1000)}s; nothing was merged, try again` };
    }
    pause(100);
  }
  try {
    return { ok: true, value: run() };
  } finally {
    try { if (fs.readFileSync(file, 'utf8').includes(token)) fs.rmSync(file, { force: true }); } catch { /* already gone */ }
  }
}
