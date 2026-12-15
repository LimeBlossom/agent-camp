/** How long the Boss may go with no session before main asks the renderer to start one, and the gap between repeat asks. */
export const BOSS_RESPAWN_GRACE_MS = 60_000;

export interface BossLiveness {
  hasBoss: boolean;
  /** A Boss PTY is live, by agent mapping or by its pty id. */
  ptyLive: boolean;
  spawning: boolean;
  sdkRunning: boolean;
  /** Every PTY rung of the Boss walk is spent, so the headless SDK wake owns the Boss. */
  sdkFallback: boolean;
}

/** Whether the Boss has no session that anything will start, which only boot and a limit switch otherwise do. */
export function bossSessionMissing(s: BossLiveness): boolean {
  return s.hasBoss && !s.ptyLive && !s.spawning && !s.sdkRunning && !s.sdkFallback;
}

/** Asks for a Boss respawn once the session has been missing for the grace, then again each grace while it stays missing. */
export class BossRespawnWatch {
  private missingSince: number | null = null;
  private lastAskAt: number | null = null;

  constructor(private readonly graceMs = BOSS_RESPAWN_GRACE_MS) {}

  due(s: BossLiveness, now: number): boolean {
    if (!bossSessionMissing(s)) {
      this.missingSince = null;
      this.lastAskAt = null;
      return false;
    }
    this.missingSince ??= now;
    if (now - this.missingSince < this.graceMs) return false;
    if (this.lastAskAt !== null && now - this.lastAskAt < this.graceMs) return false;
    this.lastAskAt = now;
    return true;
  }

  missingForMs(now: number): number {
    return this.missingSince === null ? 0 : now - this.missingSince;
  }
}
