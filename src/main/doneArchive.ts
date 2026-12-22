/**
 * Card 5368: hive/tasks-archive.jsonl, the append-only home of done cards that left tasks.json, its byte-range index,
 * and the cross-process lock every append runs under. The planning is in shared/doneArchivePlan.ts and the fs-only
 * reader in shared/doneArchiveRead.ts. Design: hive/research/task-20261212070727-5368/design.md.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalHash, planArchiveSweep, type PinCounts } from '../shared/doneArchivePlan';
import { readArchive } from '../shared/doneArchiveRead';

export const ARCHIVE_LOCK = 'tasks-archive.lock';
/** How long appendArchiveLines waits for another process's lock before it gives up. */
const APPEND_LOCK_WAIT_MS = 10_000;
const LOCK_RETRY_MS = 5;
/** A lock file with no readable pid younger than this is mid-write by its owner, not stale. */
const PARTIAL_LOCK_GRACE_MS = 2_000;
/** Longest a releasing writer yields to a waiting one. The yield ends the moment the waiter takes the lock, so this only
 *  caps a live-but-unscheduled waiter; it is far above any scheduling stall under load (a 50 ms cap let a descheduled
 *  waiter lose every round). */
const HANDOFF_MAX_MS = 1_000;
const WAIT_MARK = '.wait.';
/** A live waiter touches its mark at least every WAIT_TOUCH_MS; a mark untouched for WAIT_STALE_MS belongs to a waiter
 *  that died (SIGKILL skips the finally) whose pid may since have been reused by a long-lived process. */
const WAIT_TOUCH_MS = 200;
const WAIT_STALE_MS = 5_000;
const READ_CHUNK = 1 << 20;
const NEWLINE = 0x0a;

type Card = Record<string, unknown>;

/** Lock files this process holds, so its own appends under a held lock do not wait on themselves. */
const held = new Set<string>();

function pidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return false; // our pid but not in held: left by an earlier run of this pid
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

const RECLAIM_SUFFIX = '.reclaim';
/** A reclaim guard older than this was left by a crashed reclaimer. */
const RECLAIM_STALE_MS = 2_000;

/** Create a file with its content already in it, so a contender never reads a half-written one. */
function createFile(key: string, content: string): boolean {
  const tmp = `${key}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, content);
  try { fs.linkSync(tmp, key); return true; } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EOPNOTSUPP' && code !== 'EXDEV') throw e;
    // No hard links here (FAT/exFAT, some FUSE/network mounts): exclusive create instead. A reader may see it
    // half-written; the PARTIAL_LOCK_GRACE_MS rule in ownerAlive treats a young unreadable lock as live.
    try { fs.writeFileSync(key, content, { flag: 'wx' }); return true; } catch (e2) {
      if ((e2 as NodeJS.ErrnoException).code !== 'EEXIST') throw e2;
      return false;
    }
  } finally { try { fs.unlinkSync(tmp); } catch { /* gone */ } }
}

const createLock = (key: string): boolean => createFile(key, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));

/** Identity of the file at p: its inode and content, or null when absent. Two reads that match saw the same file. */
function fingerprint(p: string): string | null {
  try { return `${fs.statSync(p).ino}:${fs.readFileSync(p, 'utf8')}`; } catch { return null; }
}

/** Delete p only if it is still the file whose fingerprint is `seen`. It is renamed to a name only we know, checked,
 * then deleted; a different file caught by the rename is linked straight back, so no contender's live lock or guard
 * is deleted on the strength of an earlier read. */
function removeIfSame(p: string, seen: string | null): void {
  if (seen === null) return;
  const mine = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.rm`;
  try { fs.renameSync(p, mine); } catch { return; }
  try {
    if (fingerprint(mine) === seen) return;
    try { fs.linkSync(mine, p); } catch { /* a newer file already took the name */ }
  } finally { try { fs.unlinkSync(mine); } catch { /* gone */ } }
}

/** Liveness of the lock whose fingerprint is `seen` (null: gone). Unparsable content is a half-written legacy lock: live while young. */
function ownerAlive(key: string, seen: string | null): boolean | 'gone' {
  if (seen === null) return 'gone';
  try { return pidAlive((JSON.parse(seen.slice(seen.indexOf(':') + 1)) as { pid?: unknown }).pid); } catch {
    try { return Date.now() - fs.statSync(key).mtimeMs < PARTIAL_LOCK_GRACE_MS; } catch { return 'gone'; }
  }
}

/** Remove a dead holder's lock. One reclaimer at a time; the lock and the guard are only ever deleted through
 * removeIfSame against what this process read, and liveness is judged from that same read, so a stale view cannot
 * delete a live lock or another's live guard. */
function reclaimStale(key: string): void {
  const guard = key + RECLAIM_SUFFIX;
  if (!createFile(guard, JSON.stringify({ pid: process.pid, t: Math.random() }))) {
    try { if (Date.now() - fs.statSync(guard).mtimeMs > RECLAIM_STALE_MS) removeIfSame(guard, fingerprint(guard)); } catch { /* raced */ }
    return;
  }
  const myGuard = fingerprint(guard);
  try {
    const seen = fingerprint(key);
    if (ownerAlive(key, seen) === false) removeIfSame(key, seen);
  } finally { removeIfSame(guard, myGuard); }
}

/** Take the lock file once: true when taken (or already held here). A stale lock (its pid gone) is replaced. */
export function tryLock(lockFile: string): boolean {
  const key = path.resolve(lockFile);
  if (held.has(key)) return true;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (createLock(key)) { held.add(key); return true; }
    if (ownerAlive(key, fingerprint(key)) === true) return false;
    reclaimStale(key);
  }
  return false;
}

export function unlock(lockFile: string): void {
  const key = path.resolve(lockFile);
  if (!held.delete(key)) return;
  try {
    const owner = JSON.parse(fs.readFileSync(key, 'utf8')) as { pid?: unknown };
    if (owner.pid === process.pid) fs.unlinkSync(key);
  } catch { /* already gone or not ours */ }
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** Waiters announce themselves with an empty `<lock>.wait.<pid>` file so the releasing writer can hand the lock over. */
function otherWaiterAlive(lockFile: string): boolean {
  const dir = path.dirname(lockFile);
  const prefix = path.basename(lockFile) + WAIT_MARK;
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return false; }
  for (const n of names) {
    if (!n.startsWith(prefix)) continue;
    const pid = Number(n.slice(prefix.length));
    if (pid === process.pid || !pidAlive(pid)) continue;
    const mark = path.join(dir, n);
    try {
      if (Date.now() - fs.statSync(mark).mtimeMs > WAIT_STALE_MS) { fs.unlinkSync(mark); continue; }
    } catch { continue; }
    return true;
  }
  return false;
}

/** Exported so the fairness test drives the real wait path (mark, poll). */
export function lockWaiting(lockFile: string, waitMs: number): boolean {
  if (tryLock(lockFile)) return true;
  const mark = `${path.resolve(lockFile)}${WAIT_MARK}${process.pid}`;
  try { fs.writeFileSync(mark, ''); } catch { /* unmarked: still waits, only loses the handoff */ }
  try {
    const until = Date.now() + waitMs;
    let touched = Date.now();
    while (!tryLock(lockFile)) {
      const now = Date.now();
      if (now > until) return false;
      if (now - touched >= WAIT_TOUCH_MS) { touched = now; try { fs.utimesSync(mark, now / 1000, now / 1000); } catch { /* gone */ } }
      Atomics.wait(sleeper, 0, 0, LOCK_RETRY_MS);
    }
    return true;
  } finally { try { fs.unlinkSync(mark); } catch { /* already gone */ } }
}

/** After releasing, give a waiting process the lock before taking it again: no starvation by construction. Bounded,
 *  and it ends as soon as the waiter has taken the lock or no waiter is left. */
function yieldToWaiter(lockFile: string): void {
  const until = Date.now() + HANDOFF_MAX_MS;
  while (Date.now() < until && !fs.existsSync(lockFile) && otherWaiterAlive(lockFile)) Atomics.wait(sleeper, 0, 0, 1);
}

export const lockFileFor = (archiveFile: string): string => path.join(path.dirname(archiveFile), ARCHIVE_LOCK);

/** Cut a torn final line back to the last newline. Returns the size after. Caller holds the lock. */
export function repairTornTail(file: string): number {
  let fd: number;
  try { fd = fs.openSync(file, 'r+'); } catch { return 0; }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return 0;
    const one = Buffer.alloc(1);
    fs.readSync(fd, one, 0, 1, size - 1);
    if (one[0] === NEWLINE) return size;
    let end = size;
    const buf = Buffer.alloc(Math.min(READ_CHUNK, size));
    while (end > 0) {
      const start = Math.max(0, end - buf.length);
      const n = fs.readSync(fd, buf, 0, end - start, start);
      const at = buf.subarray(0, n).lastIndexOf(NEWLINE);
      if (at >= 0) { const keep = start + at + 1; fs.ftruncateSync(fd, keep); return keep; }
      end = start;
    }
    fs.ftruncateSync(fd, 0);
    return 0;
  } finally { fs.closeSync(fd); }
}

export interface AppendOptions {
  /** Test seam (crash 8): rewrite one serialized line before it is written. */
  corruptLine?: (line: string) => string;
  /** Called with the path of each fsync. */
  onFsync?: (p: string) => void;
  /** How long to wait for another process's lock before giving up; defaults to APPEND_LOCK_WAIT_MS. */
  lockWaitMs?: number;
}

/** Append cards as {...card, archivedAt}, one write() per line on an O_APPEND fd, the torn tail repaired first, all
 *  under the archive lock (taken here unless this process holds it), then fsync. */
export function appendArchiveLines(file: string, cards: readonly Card[], archivedAt: string, opts: AppendOptions = {}): void {
  const lock = lockFileFor(file);
  const mine = held.has(path.resolve(lock));
  if (!mine && !lockWaiting(lock, opts.lockWaitMs ?? APPEND_LOCK_WAIT_MS)) throw new Error(`${lock} is held by another process`);
  try {
    repairTornTail(file);
    const fd = fs.openSync(file, 'a');
    try {
      for (const card of cards) {
        let line = JSON.stringify({ ...card, archivedAt });
        if (opts.corruptLine) line = opts.corruptLine(line);
        fs.writeSync(fd, Buffer.from(line + '\n', 'utf8'));
      }
      fs.fsyncSync(fd);
      opts.onFsync?.(file);
    } finally { fs.closeSync(fd); }
  } finally {
    if (!mine) { unlock(lock); yieldToWaiter(lock); }
  }
}

interface Range { offset: number; length: number }

/** id -> byte range of its last complete line. Built once by streaming the file, then extended from the last
 *  offset while the file only grows; rebuilt when the inode changes or the file shrinks. */
export class DoneArchiveIndex {
  readonly stats = { fullBuilds: 0, incrementalReads: 0 };
  private ranges = new Map<string, Range>();
  private ino = -1;
  private offset = 0;
  constructor(readonly file: string) {}

  refresh(): void {
    let st: fs.Stats;
    try { st = fs.statSync(this.file); } catch { this.reset(); this.ino = -1; return; }
    if (st.ino !== this.ino || st.size < this.offset) {
      this.reset();
      this.ino = st.ino;
      this.stats.fullBuilds++;
      this.readFrom(st.size);
    } else if (st.size > this.offset) {
      this.stats.incrementalReads++;
      this.readFrom(st.size);
    }
  }

  private reset(): void { this.ranges = new Map(); this.offset = 0; }

  private readFrom(size: number): void {
    let fd: number;
    try { fd = fs.openSync(this.file, 'r'); } catch { return; }
    try {
      let pos = this.offset;
      let carry: Buffer = Buffer.alloc(0);
      let carryAt = pos;
      const buf = Buffer.alloc(READ_CHUNK);
      while (pos < size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
        if (n <= 0) break;
        const chunk = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
        let start = 0;
        for (let i = chunk.indexOf(NEWLINE); i >= 0; i = chunk.indexOf(NEWLINE, start)) {
          this.indexLine(chunk.subarray(start, i), carryAt + start);
          start = i + 1;
        }
        carryAt += start;
        carry = Buffer.from(chunk.subarray(start));
        pos += n;
      }
      // An unterminated tail is not indexed: the next append repairs it, and the next refresh reads from here.
      this.offset = carryAt;
    } finally { fs.closeSync(fd); }
  }

  private indexLine(line: Buffer, offset: number): void {
    if (!line.length) return;
    let card: unknown;
    try { card = JSON.parse(line.toString('utf8')); } catch { return; }
    const id = (card as { id?: unknown } | null)?.id;
    if (typeof id !== 'string') return;
    this.ranges.delete(id);
    this.ranges.set(id, { offset, length: line.length });
  }

  has(id: string): boolean { return this.ranges.has(id); }

  /** The archived card (with archivedAt), read by its byte range; undefined when unknown. */
  get(id: string): Card | undefined {
    const r = this.ranges.get(id);
    if (!r) return undefined;
    let fd: number;
    try { fd = fs.openSync(this.file, 'r'); } catch { return undefined; }
    try {
      const buf = Buffer.alloc(r.length);
      fs.readSync(fd, buf, 0, r.length, r.offset);
      return JSON.parse(buf.toString('utf8')) as Card;
    } catch { return undefined; } finally { fs.closeSync(fd); }
  }

  ids(): string[] { return [...this.ranges.keys()]; }
  get size(): number { return this.ranges.size; }
}

/** fsync a file or directory by path. */
export function fsyncPath(p: string, onFsync?: (p: string) => void): void {
  const fd = fs.openSync(p, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  onFsync?.(p);
}

/** Sweeps run this often after the one at Camp start. */
export const DONE_ARCHIVE_SWEEP_MS = 60 * 60 * 1000;
/** The first sweep (or the migration) waits this long after the router starts, so it never slows the boot. */
export const DONE_ARCHIVE_FIRST_SWEEP_MS = 60_000;

export interface DoneArchiveSweep {
  moved: number;
  live?: number;
  pinned?: PinCounts;
  archiveBytes?: number;
  /** Why nothing ran: 'locked' (another process), 'disabled' (a failed migration), 'busy', 'unreadable', 'no-hive'. */
  skipped?: string;
}
export interface DoneArchiveMigration {
  ok: boolean;
  backup: string | null;
  moved: number;
  firstMismatch?: string;
  skipped?: string;
}

export interface SweepDeps {
  file: string;
  now: number;
  recentDoneHours: number;
  /** The live card list; fresh re-reads tasks.json from disk. Null when it does not parse. */
  readLedger(fresh: boolean): unknown[] | null;
  writeLedger(tasks: unknown[]): void;
  /** Test seam (crash 1 and 5): runs after the append, before the rewrite. */
  afterAppend?: () => void;
  corruptLine?: (line: string) => string;
  onFsync?: (p: string) => void;
}

const idOf = (c: unknown): string | undefined => {
  const id = (c as { id?: unknown } | null)?.id;
  return typeof id === 'string' ? id : undefined;
};
const sizeOf = (p: string): number => { try { return fs.statSync(p).size; } catch { return 0; } };

/** Steps 0-3 of the design's sweep order; the caller holds both locks. (0) snapshot the moving cards with a hash each,
 *  (1)-(2) append them (torn tail repaired first) and fsync, (3) re-read the live list and drop only the cards whose
 *  hash still matches, so a card changed since the snapshot (by another Camp) stays live and its line is stale. */
export function sweepArchive(d: SweepDeps): DoneArchiveSweep {
  const ledger = d.readLedger(false);
  if (!ledger) return { moved: 0, skipped: 'unreadable' };
  const { move, pinned } = planArchiveSweep(ledger, { now: d.now, recentDoneHours: d.recentDoneHours });
  if (!move.length) return { moved: 0, live: ledger.length, pinned, archiveBytes: sizeOf(d.file) };
  const want = new Set(move);
  const snapshot = new Map<string, string>();
  const cards: Card[] = [];
  for (const c of ledger) {
    const id = idOf(c);
    if (id === undefined || !want.has(id) || snapshot.has(id)) continue;
    snapshot.set(id, canonicalHash(c));
    cards.push(c as Card);
  }
  appendArchiveLines(d.file, cards, new Date().toISOString(), { corruptLine: d.corruptLine, onFsync: d.onFsync });
  d.afterAppend?.();
  const current = d.readLedger(true);
  if (!current) throw new Error('tasks.json does not parse after the archive append; nothing removed');
  const kept = current.filter((c) => {
    const id = idOf(c);
    const hash = id === undefined ? undefined : snapshot.get(id);
    return hash === undefined || canonicalHash(c) !== hash;
  });
  if (kept.length !== current.length) d.writeLedger(kept);
  return { moved: current.length - kept.length, live: kept.length, pinned, archiveBytes: sizeOf(d.file) };
}

/** Migration step 3: read both files back and check every original card survives exactly once, live byte-identical in
 *  canonical form or archived with only archivedAt added. The first mismatching id, or null. */
export function verifyMigration(root: string, original: readonly unknown[]): string | null {
  const liveRaw = JSON.parse(fs.readFileSync(path.join(root, 'tasks.json'), 'utf8')) as { tasks?: unknown };
  const live = new Map<string, unknown>();
  for (const c of Array.isArray(liveRaw?.tasks) ? liveRaw.tasks : []) { const id = idOf(c); if (id !== undefined) live.set(id, c); }
  const archived = readArchive(root);
  const originalIds = new Set<string>();
  for (const card of original) {
    const id = idOf(card);
    if (id === undefined) continue;
    originalIds.add(id);
    const want = canonicalHash(card);
    if (live.has(id)) { if (canonicalHash(live.get(id)) !== want) return id; continue; }
    const line = archived.get(id);
    if (!line) return id;
    const { archivedAt: _archivedAt, ...rest } = line;
    if (canonicalHash(rest) !== want) return id;
  }
  for (const id of live.keys()) if (!originalIds.has(id)) return id;
  return null;
}
