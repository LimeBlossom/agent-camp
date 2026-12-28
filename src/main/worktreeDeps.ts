import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { lstat, readlink, realpath, symlink, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { cleanGitEnv } from './suiteNode';

export type DepLink =
  | { ok: true; skipped: boolean }
  | { ok: false; error: string };

export type DepUnlink =
  | { ok: true; removed: boolean }
  | { ok: false; error: string };

/** A `node_modules/` ignore rule matches folders only, so git would report the link as an untracked file and every
 *  clean-tree check would fail: exclude it in the repo's own info/exclude. */
function hideDepsLink(worktreeDir: string): void {
  const git = (...args: string[]) => spawnSync('git', ['-C', worktreeDir, ...args], { encoding: 'utf8', env: cleanGitEnv() });
  if (git('check-ignore', '-q', 'node_modules').status !== 1) return; // already ignored, or not a repo
  const exclude = git('rev-parse', '--path-format=absolute', '--git-path', 'info/exclude').stdout.trim();
  if (!exclude) return;
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, '\n/node_modules\n');
}

/** Link the base checkout's dependencies into an isolated worktree. */
export async function linkWorktreeDeps(baseDir: string, worktreeDir: string): Promise<DepLink> {
  const baseNodeModules = join(baseDir, 'node_modules');
  const worktreeNodeModules = join(worktreeDir, 'node_modules');
  if (!existsSync(baseNodeModules)) return { ok: true, skipped: true };

  try {
    await lstat(worktreeNodeModules);
    return { ok: true, skipped: true };
  } catch {
    // node_modules does not exist in this worktree yet.
  }

  try {
    await symlink(baseNodeModules, worktreeNodeModules, process.platform === 'win32' ? 'junction' : null);
    hideDepsLink(worktreeDir);
    return { ok: true, skipped: false };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

/** Remove the dependency link before testing whether a worktree is dirty. */
export async function unlinkWorktreeDeps(baseDir: string, worktreeDir: string): Promise<DepUnlink> {
  const baseNodeModules = join(baseDir, 'node_modules');
  const worktreeNodeModules = join(worktreeDir, 'node_modules');

  try {
    const stat = await lstat(worktreeNodeModules);
    if (!stat.isSymbolicLink()) return { ok: true, removed: false };
    const linkTarget = await readlink(worktreeNodeModules);
    const [baseTarget, worktreeTarget] = await Promise.all([
      realpath(baseNodeModules),
      realpath(resolve(worktreeDir, linkTarget))
    ]);
    if (baseTarget !== worktreeTarget) return { ok: true, removed: false };
    await unlink(worktreeNodeModules);
    return { ok: true, removed: true };
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT') return { ok: true, removed: false };
    return { ok: false, error: String(error) };
  }
}

/** True when a path exists, including a dangling symlink. */
function existsLink(p: string): boolean {
  try { lstatSync(p); return true; } catch { return false; }
}

/** Synchronous link for callers that cannot await (merge_preflight). Same rules as linkWorktreeDeps; `linked` is true
 *  only when this call made the link, so only that link is ever removed. */
export function linkWorktreeDepsSync(baseDir: string, worktreeDir: string): { ok: true; linked: boolean } | { ok: false; error: string } {
  const baseNodeModules = join(baseDir, 'node_modules');
  const worktreeNodeModules = join(worktreeDir, 'node_modules');
  if (!existsSync(baseNodeModules) || existsLink(worktreeNodeModules)) return { ok: true, linked: false };
  try {
    symlinkSync(baseNodeModules, worktreeNodeModules, process.platform === 'win32' ? 'junction' : null);
    hideDepsLink(worktreeDir);
    return { ok: true, linked: true };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

/** Synchronous counterpart of unlinkWorktreeDeps: removes only a symlink that points at the base's node_modules. */
export function unlinkWorktreeDepsSync(baseDir: string, worktreeDir: string): DepUnlink {
  const baseNodeModules = join(baseDir, 'node_modules');
  const worktreeNodeModules = join(worktreeDir, 'node_modules');
  try {
    const stat = lstatSync(worktreeNodeModules);
    if (!stat.isSymbolicLink()) return { ok: true, removed: false };
    const baseTarget = realpathSync(baseNodeModules);
    const worktreeTarget = realpathSync(resolve(worktreeDir, readlinkSync(worktreeNodeModules)));
    if (baseTarget !== worktreeTarget) return { ok: true, removed: false };
    unlinkSync(worktreeNodeModules);
    return { ok: true, removed: true };
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT') return { ok: true, removed: false };
    return { ok: false, error: String(error) };
  }
}

const LEASE_ROOT = join(tmpdir(), 'camp-deps-leases');
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 15_000;
const LOCK_POLL_MS = 20;

export type DepLease =
  | { ok: true; release: () => DepUnlink }
  | { ok: false; error: string };

const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
const sleepMs = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Run `fn` holding a per-worktree lock shared by every process on this machine (a mkdir lock; a lock whose
 *  mtime is old is a crashed holder's and is taken over; a fresh one that outlasts the wait is an error, never stolen). */
function withLeaseLock<T>(dir: string, fn: () => T, waitMs = LOCK_WAIT_MS): T {
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'lock');
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { mkdirSync(lock); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let stale = false;
      try { stale = Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS; } catch { /* released meanwhile */ }
      if (stale) { try { rmdirSync(lock); } catch { /* raced */ } continue; }
      if (Date.now() > deadline) throw new Error(`timed out after ${waitMs}ms waiting for the lease lock ${lock}, held by another process`);
      sleepMs(LOCK_POLL_MS);
    }
  }
  try { return fn(); } finally { try { rmdirSync(lock); } catch { /* already gone */ } }
}

/** Link the base's dependencies into a worktree for the length of one run, shared with any other run on the same
 *  worktree. Every run holds a lease (a file named for its pid); the link goes only when the last live lease is
 *  released and this machinery made it, so one run finishing never strips the dependencies from another still going.
 *  Leases of dead processes are ignored. A pre-existing node_modules (folder, symlink or dangling) is never touched. */
export function acquireWorktreeDepsSync(baseDir: string, worktreeDir: string, opts: { lockWaitMs?: number } = {}): DepLease {
  const dir = join(LEASE_ROOT, createHash('sha1').update(resolve(worktreeDir)).digest('hex'));
  const mine = join(dir, `lease-${process.pid}-${randomBytes(4).toString('hex')}`);
  const marker = join(dir, 'created');
  const worktreeNodeModules = join(worktreeDir, 'node_modules');
  try {
    const linked = withLeaseLock(dir, () => {
      pruneLeases(dir);
      const r = linkWorktreeDepsSync(baseDir, worktreeDir);
      if (!r.ok) return r;
      if (r.linked) writeFileSync(marker, linkIdOf(worktreeNodeModules) ?? '');
      // Only a link this mechanism made is joined (a user's link is never ours, a stale marker alone proves nothing).
      if (r.linked || ownsLink(marker, worktreeNodeModules)) {
        if (!r.linked) upgradeLegacyMarker(marker, worktreeNodeModules);
        writeFileSync(mine, String(process.pid));
      }
      return r;
    }, opts.lockWaitMs);
    if (!linked.ok) return linked;
  } catch (error) {
    return { ok: false, error: String(error) };
  }
  const release = (): DepUnlink => {
    try {
      return withLeaseLock(dir, () => {
        rmSync(mine, { force: true });
        pruneLeases(dir);
        if (leaseNames(dir).length > 0) return { ok: true, removed: false } as DepUnlink;
        const ours = ownsLink(marker, worktreeNodeModules);
        rmSync(marker, { force: true });
        if (!ours) return { ok: true, removed: false } as DepUnlink;
        return unlinkWorktreeDepsSync(baseDir, worktreeDir);
      }, opts.lockWaitMs);
    } catch (error) {
      // The lock was not taken, so drop this run's own lease without it: left behind, it keeps the link alive for this process's life.
      try { rmSync(mine, { force: true }); } catch { /* best effort */ }
      return { ok: false, error: String(error) };
    }
  };
  return { ok: true, release };
}

/** Identity of the link itself (its own inode, not its target's), or null when there is no entry. The change time is part of
 *  it because a filesystem such as ext4 hands a freed inode number to the next link made, so dev:ino alone can match a link
 *  the user made after ours was removed. */
const linkIdOf = (p: string): string | null => { try { const s = lstatSync(p, { bigint: true }); return `${s.dev}:${s.ino}:${s.ctimeNs}`; } catch { return null; } };

/** Rewrites a matching legacy dev:ino marker to the full dev:ino:ctimeNs identity, so later joins match the change time too. */
function upgradeLegacyMarker(marker: string, wnm: string): void {
  let recorded: string;
  try { recorded = readFileSync(marker, 'utf8'); } catch { return; }
  const current = linkIdOf(wnm);
  if (current !== null && recorded.split(':').length === 2) writeFileSync(marker, current);
}

/** True only when the marker was written for the link now at `wnm`: a stale marker, or a link the user made since, never
 *  matches, so neither is joined or removed. */
function ownsLink(marker: string, wnm: string): boolean {
  let recorded: string;
  try { recorded = readFileSync(marker, 'utf8'); } catch { return false; }
  const current = linkIdOf(wnm);
  if (current === null) return false;
  // A marker written before the change time joined the identity holds dev:ino only; accept it so a lease alive across the upgrade still releases its link.
  return recorded === current || (recorded.split(':').length === 2 && recorded === current.split(':').slice(0, 2).join(':'));
}

const leaseNames = (dir: string): string[] => { try { return readdirSync(dir).filter((n) => n.startsWith('lease-')); } catch { return []; } };
function pruneLeases(dir: string): void {
  for (const n of leaseNames(dir)) {
    const pid = Number(n.split('-')[1]);
    if (!pidAlive(pid)) rmSync(join(dir, n), { force: true });
  }
}
