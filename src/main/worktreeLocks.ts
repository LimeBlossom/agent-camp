/**
 * Clears the index.lock and HEAD.lock a dead git left in one linked worktree, before the next session starts there.
 * Ending a jailed session SIGKILLs any git running in it (agentJail.ts: --unshare-pid with --die-with-parent), as a
 * crash or a reboot does, and a killed git cannot remove its own lock.
 */
import { lstatSync, readdirSync, readlinkSync, realpathSync, unlinkSync } from 'node:fs';
import { uptime } from 'node:os';
import { basename, join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseProcCmdline, readProcEntries, type ProcEntry } from './agentJobs';
import { readProcBytes, settle, type ProcBytes } from './procEnviron';
import { KILL_GRACE_MS } from './procKill';

/** The per-worktree locks. Ref locks live in the common dir, shared by every worktree, and are never touched. */
const WORKTREE_LOCKS = ['index.lock', 'HEAD.lock'];
/** An ended session's processes get KILL_GRACE_MS before the sweep, so a holder still there after this is not one of them. */
const HOLDER_WAIT_MS = KILL_GRACE_MS + 1_000;
const HOLDER_POLL_MS = 100;

export interface LockEvent {
  action: 'cleared' | 'left';
  path: string;
  size: number;
  ageMs: number;
  /** Why it was orphaned, or why it was left. */
  why: string;
}

export interface LockOptions {
  onLock?: (e: LockEvent) => void;
  /** How long a live holder may take to end before the lock is left alone. */
  waitMs?: number;
  /** The processes holders are looked for in, read again on every poll; the whole host's when unset. */
  procs?: () => ProcEntry[];
}

const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
const within = (p: string, root: string): boolean => p === root || p.startsWith(root + sep);
const lockStat = (p: string): { ino: number; mtimeMs: number; size: number } | null => {
  try { const s = lstatSync(p); return s.isFile() ? s : null; } catch { return null; }
};
const isGit = (argv: readonly string[]): boolean => /^git(-|$)/.test(basename(argv[0] ?? ''));
const isGone = (e: unknown): boolean => ['ENOENT', 'ESRCH'].includes((e as NodeJS.ErrnoException).code ?? '');

function hasOpen(pid: number, file: string): boolean {
  let fds: string[];
  try { fds = readdirSync(`/proc/${pid}/fd`); } catch { return false; }
  return fds.some((fd) => { try { return readlinkSync(`/proc/${pid}/fd/${fd}`) === file; } catch { return false; } });
}

/** Whether an argument or GIT_* variable (`--git-dir=<path>`, `GIT_DIR=<path>`) names one of `roots` or a path in it. */
const names = (text: string, roots: readonly string[]): boolean =>
  [text, text.slice(text.indexOf('=') + 1)].some((v) => roots.some((r) => within(v, r)));

/** A process's environment, or its command line, read again for as long as an execve in progress leaves it untrustworthy. */
function settled(pid: number, name?: 'cmdline'): ProcBytes {
  let bytes: ProcBytes = 'unsettled';
  settle([pid], () => (bytes = readProcBytes(pid, name)) !== 'unsettled');
  return bytes;
}

/** The live process that may still need `lock`, in words; null when there is none. What cannot be read counts as one. */
function liveHolder(lock: string, dir: string, gitDir: string, table: () => ProcEntry[]): string | null {
  const procs = table();
  if (!procs.length) return 'the running processes cannot be read';
  const roots = [...new Set([dir, real(dir), gitDir])];
  for (const p of procs) {
    if (p.state === 'Z' || p.state === 'X') continue;
    if (hasOpen(p.pid, lock)) return `process ${p.pid} has it open`;
    // An empty command line can be a git in the middle of its execve. A kernel thread's or a zombie's settles as empty.
    let { argv } = p;
    if (!argv.length) {
      const bytes = settled(p.pid, 'cmdline');
      if (bytes === 'gone') continue;
      if (bytes === 'unsettled') return `process ${p.pid} cannot be inspected`;
      argv = parseProcCmdline(bytes);
    }
    if (!isGit(argv)) continue;
    try {
      const cwd = readlinkSync(`/proc/${p.pid}/cwd`);
      const bytes = settled(p.pid);
      if (bytes === 'gone') continue;
      if (bytes === 'unsettled') return `git process ${p.pid} cannot be inspected`;
      const env = bytes.toString('utf8').split('\0').filter((v) => v.startsWith('GIT_'));
      if (roots.some((r) => within(cwd, r)) || [...argv, ...env].some((v) => names(v, roots))) return `git process ${p.pid} is running in the worktree`;
    } catch (e) {
      if (!isGone(e)) return `git process ${p.pid} cannot be inspected`;
    }
  }
  return null;
}

async function clearLock(lock: string, dir: string, gitDir: string, o: LockOptions): Promise<void> {
  const giveUpAt = Date.now() + (o.waitMs ?? HOLDER_WAIT_MS);
  for (;;) {
    const st = lockStat(lock);
    if (!st) return;
    const tell = (action: LockEvent['action'], why: string): void =>
      o.onLock?.({ action, path: lock, size: st.size, ageMs: Math.max(0, Math.round(Date.now() - st.mtimeMs)), why });
    // No process outlives a reboot, so an older lock is orphaned whatever runs in the worktree now.
    const beforeBoot = st.mtimeMs < Date.now() - uptime() * 1000;
    const holder = beforeBoot ? null : liveHolder(lock, dir, gitDir, o.procs ?? readProcEntries);
    if (!holder) {
      const now = lockStat(lock);
      if (!now) return;
      // Another git took the lock while the processes were read: judge that one afresh.
      if (now.ino !== st.ino || now.mtimeMs !== st.mtimeMs) continue;
      try { unlinkSync(lock); } catch (e) {
        if (!isGone(e)) tell('left', `it could not be removed: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      tell('cleared', beforeBoot ? 'it is older than the last boot' : 'no live process holds it and no git runs in the worktree');
      return;
    }
    if (Date.now() >= giveUpAt) { tell('left', holder); return; }
    await delay(HOLDER_POLL_MS);
  }
}

/** Clears the orphaned locks of the linked worktree at `dir`, waiting for an ended session's git to go first. Does
 *  nothing for a main checkout or a folder that is not a worktree's root. `git` returns stdout, null on failure. */
export async function clearOrphanLocks(dir: string, git: (cwd: string, args: string[]) => Promise<string | null>, o: LockOptions = {}): Promise<void> {
  const [gitDir, common, top] = (await git(dir, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel']) ?? '').split('\n');
  if (!gitDir || !common || !top || real(top) !== real(dir) || real(gitDir) === real(common)) return;
  for (const name of WORKTREE_LOCKS) await clearLock(join(real(gitDir), name), dir, real(gitDir), o);
}
