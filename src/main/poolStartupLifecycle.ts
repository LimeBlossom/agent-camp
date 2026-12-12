import { randomUUID } from 'node:crypto';

export const POOL_LAUNCH_ENV = 'HIVE_POOL_LAUNCH_ID';

/** In-memory correlation for pooled PTY startup. It records lifecycle facts only. */
export interface PoolStartupRecord {
  kind: 'pty-spawned' | 'session-start' | 'early-exit' | 'session-start-timeout' | 'spawn-error';
  agentId: string;
  claimId: string;
  ptyId?: string;
  sessionId?: string;
  exitCode?: number;
  signal?: number;
  reason?: 'spawn_error';
  observationMs?: number;
  launchId?: string;
  at: number;
}

export type PoolSpawnRecord = PoolStartupRecord & { kind: 'pty-spawned'; ptyId: string; launchId: string };

type Pending = { agentId: string; claimId: string; ptyId: string; spawnedAt: number; launchId: string };

export class PoolStartupLifecycle {
  private readonly launches = new Map<string, Pending>();
  constructor(private readonly options: { observationMs: number }) {}

  spawned(input: Omit<Pending, 'launchId'>): PoolSpawnRecord {
    // A delayed hook may even outlive the Camp process that started its PTY.
    const launch = { ...input, launchId: randomUUID() };
    this.launches.set(input.ptyId, launch);
    return { kind: 'pty-spawned', agentId: input.agentId, claimId: input.claimId, ptyId: input.ptyId, launchId: launch.launchId, at: input.spawnedAt };
  }

  discard(agentId: string, ptyId: string): void {
    if (this.match(agentId, ptyId)) this.launches.delete(ptyId);
  }

  sessionStart(input: { agentId: string; ptyId: string; launchId: string | undefined; sessionId?: string; at: number }): PoolStartupRecord | undefined {
    const launch = this.match(input.agentId, input.ptyId);
    if (!launch || launch.launchId !== input.launchId) return;
    this.launches.delete(input.ptyId);
    return { kind: 'session-start', agentId: launch.agentId, claimId: launch.claimId, ptyId: launch.ptyId, launchId: launch.launchId, ...(input.sessionId ? { sessionId: input.sessionId } : {}), at: input.at };
  }

  exited(input: { agentId: string; ptyId: string; exitCode: number; signal: number; at: number }): PoolStartupRecord | undefined {
    const launch = this.match(input.agentId, input.ptyId);
    if (!launch) return;
    this.launches.delete(input.ptyId);
    return { kind: 'early-exit', agentId: launch.agentId, claimId: launch.claimId, ptyId: launch.ptyId, launchId: launch.launchId, exitCode: input.exitCode, signal: input.signal, at: input.at };
  }

  expire(input: { agentId: string; claimId: string; ptyId: string; launchId: string; at: number }): PoolStartupRecord | undefined {
    const launch = this.match(input.agentId, input.ptyId);
    if (!launch || launch.claimId !== input.claimId || launch.launchId !== input.launchId || input.at - launch.spawnedAt < this.options.observationMs) return;
    this.launches.delete(launch.ptyId);
    return { kind: 'session-start-timeout', agentId: launch.agentId, claimId: launch.claimId, ptyId: launch.ptyId, launchId: launch.launchId, observationMs: this.options.observationMs, at: input.at };
  }

  spawnError(input: { agentId: string; claimId: string; reason: 'spawn_error'; at: number }): PoolStartupRecord {
    return { kind: 'spawn-error', ...input };
  }

  pending(): Array<{ agentId: string; claimId: string; ptyId: string }> {
    return [...this.launches.values()].map(({ agentId, claimId, ptyId }) => ({ agentId, claimId, ptyId }));
  }

  hasPending(input: { agentId: string; claimId: string; ptyId: string; launchId: string }): boolean {
    const launch = this.match(input.agentId, input.ptyId);
    return launch?.claimId === input.claimId && launch.launchId === input.launchId;
  }

  private match(agentId: string, ptyId: string): Pending | undefined {
    const launch = this.launches.get(ptyId);
    return launch?.agentId === agentId ? launch : undefined;
  }
}
