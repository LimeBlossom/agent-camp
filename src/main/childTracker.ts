import type { ChildProcess } from 'node:child_process';

/** SIGTERM to SIGKILL grace when a tracked child is ended on quit. */
export const CHILD_KILL_GRACE_MS = 2000;

/**
 * Live children a manager started, so quitting can end them instead of orphaning them.
 * Children must be spawned `detached: true` so each leads its own process group and the
 * kill reaches grandchildren too (POSIX; on Windows it falls back to the child itself).
 */
export class ChildTracker {
  private readonly live = new Set<ChildProcess>();

  track(child: ChildProcess): void {
    this.live.add(child);
    const drop = (): void => { this.live.delete(child); };
    child.once('close', drop);
    child.once('error', drop);
  }

  get size(): number { return this.live.size; }

  /** SIGTERM every live child's group now, SIGKILL whatever is still alive after the grace. */
  killAll(graceMs = CHILD_KILL_GRACE_MS): void {
    for (const child of [...this.live]) {
      signalGroup(child, 'SIGTERM');
      const t = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) signalGroup(child, 'SIGKILL'); }, graceMs);
      t.unref?.();
    }
  }
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch { try { child.kill(signal); } catch { /* gone */ } }
}
