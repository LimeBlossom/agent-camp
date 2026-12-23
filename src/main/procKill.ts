/**
 * Process-tree termination helpers (PID-release hardening).
 *
 * Every explicit kill path used to be a bare node-pty `proc.kill()` — SIGHUP to
 * the DIRECT child only. Two leaks follow: (1) a child that ignores/queues
 * SIGHUP never dies, so its PID lingers for the machine's uptime; (2) even when
 * the child dies, its own children (MCP servers, helper daemons the session
 * started) are orphaned to PID 1 and never released. With the breaker/heartbeat
 * spawning and killing sessions all day, PIDs accumulate steadily.
 *
 * The fix: the pty child is a session leader (forkpty does setsid), so its
 * process GROUP covers its descendants — after a graceful kill, verify and then
 * SIGKILL the whole group (POSIX) or `taskkill /T /F` the tree (Windows).
 *
 * Deliberate scope: callers apply this on EXPLICIT kills (breaker stop, archive,
 * respawn, app quit, hidden check sessions) — never on a natural exit, where a
 * daemon the agent intentionally left running (a dev server started via a Bash
 * tool) must survive its parent session.
 */
import { spawnSync } from 'node:child_process';

/** Grace between the polite signal and the SIGKILL escalation. */
export const KILL_GRACE_MS = 4_000;

/** Is the process still alive? Signal 0 probes without touching it. */
export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Forcefully kill pid and its descendants NOW. Group-SIGKILL on POSIX (falls
 *  back to the single pid when the group id is gone); `taskkill /T /F` on
 *  Windows. Killing the group of an already-dead leader is exactly the
 *  orphan-reaping case: any surviving members still hold the group id. */
export function hardKillTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { timeout: 10_000 }); } catch { /* gone */ }
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
}

/** Snapshot the live members of process group `pgid` as pid -> start time
 *  (`lstart`, a stable full-precision timestamp). Returns null when `ps`
 *  itself fails — callers must treat null as "cannot verify", never as
 *  "group is empty". */
export function groupMembers(pgid: number): Map<number, string> | null {
  try {
    const r = spawnSync('ps', ['-axo', 'pid=,pgid=,lstart='], { timeout: 2_000 });
    if (r.error || r.status !== 0) return null;
    const out = new Map<number, string>();
    for (const line of String(r.stdout ?? '').split('\n')) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.+\S)\s*$/);
      if (m && Number(m[2]) === pgid) out.set(Number(m[1]), m[3]);
    }
    return out;
  } catch {
    return null;
  }
}

/** Decide whether the delayed sweep may group-SIGKILL. The hazard this guards
 *  (seen live 2026-08-30, T1007): once the leader AND its whole group are
 *  gone, the kernel can recycle the pid as the pgid of an UNRELATED new
 *  process group — a Claude session's background task, say — and the delayed
 *  `kill(-pid)` then executes an innocent bystander. Under fork-heavy load
 *  (parallel pytest suites) recycling happens within the 4s grace.
 *
 *  Sweep exactly when the group still holds at least one member from the
 *  original snapshot (same pid AND same start time — the orphan-reaping case
 *  this helper exists for). Skip when the group is empty (nothing to reap) or
 *  when every current member is a stranger (pgid recycled). When either
 *  snapshot is null (`ps` failed), fall back to sweeping — the pre-guard
 *  behavior — rather than silently leaking. */
export function shouldSweep(
  before: Map<number, string> | null,
  after: Map<number, string> | null
): boolean {
  if (before === null || after === null) return true;
  if (after.size === 0) return false;
  for (const [pid, started] of after) {
    if (before.get(pid) === started) return true;
  }
  return false;
}

/** After a graceful kill (node-pty's SIGHUP), make sure the PIDs actually get
 *  released: wait a short grace, then sweep the process tree. Runs even when
 *  the leader died promptly — the sweep is what reaps grandchildren the polite
 *  signal never reached. Before sweeping, the group membership is re-checked
 *  against a snapshot taken here, so a recycled pgid is never group-killed
 *  (see shouldSweep). The timer is unref'd so it can never keep the app
 *  alive during quit. */
/** How long a quit waits for agent trees to leave on SIGTERM before SIGKILL. */
export const QUIT_REAP_GRACE_MS = 3_000;

const groupAlive = (pgid: number): boolean => { try { process.kill(-pgid, 0); return true; } catch { return false; } };

/** The groups among pgids with a member that is not a zombie: kill(-pgid, 0)
 *  still finds a group whose dead members the parent has not reaped yet. */
function groupsWithLiveMembers(pgids: readonly number[]): Set<number> {
  const want = new Set(pgids);
  const r = spawnSync('ps', ['-axo', 'pgid=,stat='], { timeout: 2_000 });
  if (r.error || r.status !== 0) return new Set(pgids.filter(groupAlive));
  const out = new Set<number>();
  for (const line of String(r.stdout ?? '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\S+)/);
    if (m && want.has(Number(m[1])) && !m[2].startsWith('Z')) out.add(Number(m[1]));
  }
  return out;
}

/** POSIX quit-time reap, blocking: the app exits straight after, so ensureKilled's
 *  unref'd timer never fires and a session that ignores the pty's SIGHUP outlives
 *  the app. SIGTERMs each group, waits up to graceMs for them to empty, then
 *  SIGKILLs any group that still holds an original member (see shouldSweep). */
export function reapTreesNow(pids: readonly number[], graceMs = QUIT_REAP_GRACE_MS): void {
  if (process.platform === 'win32') return;
  const live = pids.filter((p) => Number.isInteger(p) && p > 0 && groupAlive(p));
  const before = new Map(live.map((p) => [p, groupMembers(p)] as const));
  for (const p of live) {
    try { process.kill(-p, 'SIGTERM'); } catch { try { process.kill(p, 'SIGTERM'); } catch { /* gone */ } }
  }
  const deadline = Date.now() + graceMs;
  const tick = new Int32Array(new SharedArrayBuffer(4));
  let left = groupsWithLiveMembers(live);
  while (Date.now() < deadline && left.size > 0) {
    Atomics.wait(tick, 0, 0, 100);
    left = groupsWithLiveMembers([...left]);
  }
  for (const p of left) {
    if (shouldSweep(before.get(p) ?? null, groupMembers(p))) hardKillTree(p);
  }
}

/** The terminals pid holds: its direct children that lead their own session on a tty. Its helpers and detached
 *  jobs have no tty, so the crash guard and Unity's display are never among them. */
export function heldTerminalPids(pid: number | undefined, psText?: string): number[] {
  if (!pid || process.platform === 'win32') return [];
  const text = psText ?? String(spawnSync('ps', ['-axo', 'pid=,ppid=,sid=,tty='], { timeout: 2_000 }).stdout ?? '');
  const out: number[] = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)/);
    if (m && Number(m[2]) === pid && m[1] === m[3] && !m[4].startsWith('?')) out.push(Number(m[1]));
  }
  return out;
}

export function ensureKilled(pid: number | undefined, graceMs = KILL_GRACE_MS): void {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    const t = setTimeout(() => hardKillTree(pid), graceMs);
    t.unref?.();
    return;
  }
  const before = groupMembers(pid);
  const t = setTimeout(() => {
    if (shouldSweep(before, groupMembers(pid))) hardKillTree(pid);
  }, graceMs);
  t.unref?.();
}
