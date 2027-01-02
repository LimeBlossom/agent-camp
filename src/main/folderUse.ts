/** Whether a running process uses a folder: the last fact a start reads before it takes a branch from a worktree whose
 *  holder is mid-turn elsewhere (cardClone.holderUse). */
import { readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { sep } from 'node:path';
import type { ProcEntry } from './agentJobs';

const isGone = (e: unknown): boolean => ['ENOENT', 'ESRCH'].includes((e as NodeJS.ErrnoException).code ?? '');

/** The pids in `roots` and everything below them. */
function treeOf(procs: readonly ProcEntry[], roots: readonly number[]): Set<number> {
  const children = new Map<number, number[]>();
  for (const p of procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid]);
  const tree = new Set<number>();
  const next = [...roots];
  for (let pid = next.pop(); pid !== undefined; pid = next.pop()) {
    if (tree.has(pid)) continue;
    tree.add(pid);
    next.push(...(children.get(pid) ?? []));
  }
  return tree;
}

/** 'using' when a process has its cwd or an open file in `folder`. 'unknown' when no process can be read, or one below
 *  `roots` (the holder's own sessions) cannot be; any other unreadable process, another user's say, is passed over.
 *  A session with no pid, or no session at all, leaves nothing to tell the holder's processes by, so any may be one. */
export function folderOpen(folder: string, procs: readonly ProcEntry[], roots: readonly (number | undefined)[]): 'using' | 'free' | 'unknown' {
  if (!procs.length) return 'unknown';
  let real = folder;
  try { real = realpathSync(folder); } catch { /* compared as spelled */ }
  const within = (p: string): boolean => p === real || p.startsWith(real + sep);
  const pids = roots.filter((pid) => pid !== undefined);
  const own = pids.length && pids.length === roots.length ? treeOf(procs, pids) : null;
  let unread = false;
  for (const { pid, state } of procs) {
    if (state === 'Z' || state === 'X') continue;
    try {
      if (within(readlinkSync(`/proc/${pid}/cwd`))) return 'using';
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        try { if (within(readlinkSync(`/proc/${pid}/fd/${fd}`))) return 'using'; } catch (e) { if (!isGone(e)) throw e; }
      }
    } catch (e) {
      if (!isGone(e) && (!own || own.has(pid))) unread = true;
    }
  }
  return unread ? 'unknown' : 'free';
}
