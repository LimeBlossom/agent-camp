/** Operator control flags live in the main process (ControlRegistry) and reach the tile through control:changed. */
export const LIVE_CONTROL_FIELDS = ['toolsBlocked', 'halted'] as const;

/** The agent without its live control flags: a saved copy would outlive the halt it records, with nothing to clear it. */
export function withoutLiveControl<T extends object>(agent: T): Omit<T, (typeof LIVE_CONTROL_FIELDS)[number]> {
  const copy = { ...agent } as Record<string, unknown>;
  for (const f of LIVE_CONTROL_FIELDS) delete copy[f];
  return copy as Omit<T, (typeof LIVE_CONTROL_FIELDS)[number]>;
}

/**
 * Keeps the newest control state per agent. A snapshot is requested, a control:changed event can land
 * before its reply, and the reply then describes an older state: comparing ControlRegistry versions
 * lets the newer one win whichever arrives last.
 */
export class ControlVersionGate {
  private readonly seen = new Map<string, number>();

  /** Whether a control:changed event at this version is newer than what the agent shows. */
  acceptEvent(agentId: string, version: number | undefined): boolean {
    if (version === undefined) return true;
    if (version <= (this.seen.get(agentId) ?? -1)) return false;
    this.seen.set(agentId, version);
    return true;
  }

  /** Whether a snapshot read at this version is at least as new as the last event the agent took. */
  acceptSnapshot(agentId: string, version: number | undefined): boolean {
    if (version === undefined) return !this.seen.has(agentId);
    if (version < (this.seen.get(agentId) ?? -1)) return false;
    this.seen.set(agentId, version);
    return true;
  }
}

export interface ControlFlags { paused: boolean; halted: boolean }
interface ControlTile { id: string; toolsBlocked?: boolean; halted?: boolean }

/** The tile updates a flags snapshot calls for: skipped for agents whose newer event already landed, or already matching. */
export function controlSnapshotUpdates(
  snap: { version: number; agents: Record<string, ControlFlags> },
  gate: ControlVersionGate,
  tiles: readonly ControlTile[]
): Array<{ id: string; toolsBlocked: boolean; halted: boolean }> {
  const out: Array<{ id: string; toolsBlocked: boolean; halted: boolean }> = [];
  for (const tile of tiles) {
    const flags = snap.agents[tile.id];
    if (!flags || !gate.acceptSnapshot(tile.id, snap.version)) continue;
    if (!!tile.toolsBlocked !== flags.paused || !!tile.halted !== flags.halted) {
      out.push({ id: tile.id, toolsBlocked: flags.paused, halted: flags.halted });
    }
  }
  return out;
}
