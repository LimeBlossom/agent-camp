/**
 * Disk inputs of the fleet snapshot (the 'fleet:agents' step), cached on file mtimes.
 * The snapshot runs every 8s on the main thread; the registry and task ledger parse and
 * the per-agent inbox readdir only repeat when the file or directory actually changed.
 */
import { statSync } from 'node:fs';

export interface FleetInputsDeps {
  /** Hive root, or null when none is open. */
  root: () => string | null;
  readRegistry: () => unknown;
  readTasks: () => unknown;
  /** Count the inbox .json files of one agent. */
  countInbox: (agentId: string) => number;
  inboxDir: (agentId: string) => string;
  /** mtime and size of a path, or null when it is missing. */
  stat?: (path: string) => { mtimeMs: number; size: number } | null;
}

function defaultStat(path: string): { mtimeMs: number; size: number } | null {
  try { const s = statSync(path); return { mtimeMs: s.mtimeMs, size: s.size }; } catch { return null; }
}

export class FleetInputs {
  private cache = new Map<string, { key: string; value: unknown }>();
  constructor(private readonly deps: FleetInputsDeps) {}

  private cached<T>(slot: string, path: string, load: () => T): T {
    const s = (this.deps.stat ?? defaultStat)(path);
    const key = s ? `${s.mtimeMs}:${s.size}` : 'missing';
    const hit = this.cache.get(slot);
    if (hit && hit.key === key) return hit.value as T;
    const value = load();
    this.cache.set(slot, { key, value });
    return value;
  }

  registry<T>(): T {
    const root = this.deps.root();
    return root ? this.cached(`registry:${root}`, `${root}/registry.json`, this.deps.readRegistry) as T : this.deps.readRegistry() as T;
  }

  tasks<T>(): T {
    const root = this.deps.root();
    return root ? this.cached(`tasks:${root}`, `${root}/tasks.json`, this.deps.readTasks) as T : this.deps.readTasks() as T;
  }

  inboxBacklog(agentId: string): number {
    return this.cached(`inbox:${agentId}`, this.deps.inboxDir(agentId), () => this.deps.countInbox(agentId));
  }

  /** Forget cached inboxes of agents no longer in the registry. */
  prune(liveIds: Set<string>): void {
    for (const k of this.cache.keys()) if (k.startsWith('inbox:') && !liveIds.has(k.slice(6))) this.cache.delete(k);
  }
}
