/**
 * Whether a worktree's ignored files are byte-identical to the main checkout's copies. `differingNow` reads in
 * place, for code already in a child process; `MainCopyMemory` reads asynchronously and remembers each file's
 * answer, for the hive host. Only ever reads either side; a file that cannot be read counts as different.
 */

import { closeSync, existsSync, lstatSync, openSync, readSync } from 'node:fs';
import { open } from 'node:fs/promises';
import * as path from 'node:path';

/** Bytes read per side per step when confirming a worktree file is main's copy. */
const COMPARE_CHUNK_BYTES = 64 * 1024;
/** The same for the async compare, where each step is a round trip through the thread pool. */
const ASYNC_CHUNK_BYTES = 256 * 1024;

/** Identity of both copies of `entry`, or null when either is not a readable regular file. ctime is in it because
 *  a write that puts the old size and mtime back still moves ctime. */
function pairSignature(root: string, main: string, entry: string): string | null {
  const one = (dir: string): string | null => {
    const s = lstatSync(path.join(dir, entry), { bigint: true });
    return s.isFile() ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : null;
  };
  try {
    const a = one(root); const b = one(main);
    return a && b ? `${a}|${b}` : null;
  } catch { return null; }
}

/** The entries that are not main's bytes, read in place. An entry that changed while the list was read is one of them. */
export function differingNow(root: string, main: string, entries: readonly string[]): string[] {
  const before = entries.map((e) => pairSignature(root, main, e));
  const same = entries.map((e, i) => before[i] !== null && sameBytes(path.join(root, e), path.join(main, e)));
  return entries.filter((e, i) => !same[i] || pairSignature(root, main, e) !== before[i]);
}

/** Streamed compare that stops at the first differing chunk; false on any read error. */
function sameBytes(x: string, y: string): boolean {
  try {
    const fx = openSync(x, 'r');
    try {
      const fy = openSync(y, 'r');
      try {
        const bx = Buffer.alloc(COMPARE_CHUNK_BYTES); const by = Buffer.alloc(COMPARE_CHUNK_BYTES);
        for (;;) {
          const nx = readSync(fx, bx, 0, COMPARE_CHUNK_BYTES, null);
          const ny = readSync(fy, by, 0, COMPARE_CHUNK_BYTES, null);
          if (nx !== ny) return false;
          if (nx === 0) return true;
          if (!bx.subarray(0, nx).equals(by.subarray(0, ny))) return false;
        }
      } finally { closeSync(fy); }
    } finally { closeSync(fx); }
  } catch { return false; }
}

/** `sameBytes` without blocking the caller's thread. Throws on a read error, so a passing one is not remembered. */
async function sameBytesAsync(x: string, y: string): Promise<boolean> {
  const fx = await open(x, 'r');
  try {
    const fy = await open(y, 'r');
    try {
      const bx = Buffer.alloc(ASYNC_CHUNK_BYTES); const by = Buffer.alloc(ASYNC_CHUNK_BYTES);
      for (;;) {
        const { bytesRead: nx } = await fx.read(bx, 0, ASYNC_CHUNK_BYTES, null);
        const { bytesRead: ny } = await fy.read(by, 0, ASYNC_CHUNK_BYTES, null);
        if (nx !== ny) return false;
        if (nx === 0) return true;
        if (!bx.subarray(0, nx).equals(by.subarray(0, ny))) return false;
      }
    } finally { await fy.close(); }
  } finally { await fx.close(); }
}

interface Compared { signature: string; same: boolean }

/** Compares in the background, one worktree at a time, and remembers each file's answer under the signature taken
 *  before it was read. An answer counts only while both copies still carry that signature, so a caller that asks
 *  again right before a delete sees any change made since, and only changed files are read again. */
export class MainCopyMemory {
  private readonly trees = new Map<string, Map<string, Compared>>();
  private readonly running = new Map<string, Promise<void>>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly same: (x: string, y: string) => Promise<boolean> = sameBytesAsync) {}

  /** The entries known not to be main's bytes, [] when all are, or null while they are being read (ask again later).
   *  Groups are read in order, and one with a differing file ends the reading: the tree is held already. */
  differing(root: string, main: string, groups: ReadonlyArray<readonly string[]>): string[] | null {
    if (this.running.has(root)) return null;
    const known = this.trees.get(root);
    for (const group of groups) {
      const bad: string[] = [];
      let unread = false;
      for (const entry of group) {
        const signature = pairSignature(root, main, entry);
        const prior = known?.get(entry);
        if (signature === null) bad.push(entry);
        else if (prior?.signature !== signature) unread = true;
        else if (!prior.same) bad.push(entry);
      }
      if (bad.length) return bad;
      if (unread) { this.start(root, main, groups); return null; }
    }
    return [];
  }

  /** Resolves once no comparison is queued or running. */
  async settled(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running.values()]);
  }

  private start(root: string, main: string, groups: ReadonlyArray<readonly string[]>): void {
    for (const tree of [...this.trees.keys()]) if (!existsSync(tree)) this.trees.delete(tree);
    const run = this.queue
      .then(() => this.read(root, main, groups))
      .catch((e) => { console.error('[worktree closeout] comparing with the main checkout failed:', e); })
      .then(() => { this.running.delete(root); });
    this.running.set(root, run);
    this.queue = run;
  }

  private async read(root: string, main: string, groups: ReadonlyArray<readonly string[]>): Promise<void> {
    const known = this.trees.get(root) ?? new Map<string, Compared>();
    this.trees.set(root, known);
    for (const group of groups) {
      let held = false;
      for (const entry of group) {
        const signature = pairSignature(root, main, entry);
        if (signature === null) { held = true; continue; }
        const prior = known.get(entry);
        let same: boolean;
        try {
          same = prior?.signature === signature ? prior.same : await this.same(path.join(root, entry), path.join(main, entry));
        } catch (e) {
          // Left unanswered: the next call reads it again, and nothing is removed until it has been read.
          console.error('[worktree closeout] could not read', entry, e);
          known.delete(entry);
          continue;
        }
        known.set(entry, { signature, same });
        if (!same) held = true;
      }
      if (held) return;
    }
  }
}
