import { spawnHeldByRestart, type RestartPendingState } from './restartPending';

export interface GateOpts { id: string; hive?: { id: string }; userStart?: boolean }

export interface HeldStart<O extends GateOpts = GateOpts, W = unknown> { opts: O; owner: W | null }

/** Starts the restart hold refused, one per agent (the latest wins), replayed when the hold lifts. */
export class HeldStarts<O extends GateOpts = GateOpts, W = unknown> {
  private readonly byAgent = new Map<string, HeldStart<O, W>>();
  hold(opts: O, owner: W | null): void { this.byAgent.set(opts.hive?.id ?? opts.id, { opts, owner }); }
  /** `alive` filters the recorded owners: a window gone since the start was held replays as null. */
  take(alive: (owner: W) => boolean = () => true): HeldStart<O, W>[] {
    const all = [...this.byAgent.values()].map((h) => (h.owner && !alive(h.owner) ? { opts: h.opts, owner: null } : h));
    this.byAgent.clear();
    return all;
  }
}

export interface GateDeps<O extends GateOpts, W> {
  state: () => RestartPendingState | null;
  hasMail: (agentId: string) => boolean;
  cards: (agentId: string) => Parameters<typeof spawnHeldByRestart>[1]['cards'];
  begin: (key: string) => () => void;
  held: HeldStarts<O, W>;
  /** The Boss's PTY hold: a reason to refuse this start, or null. Required, so no spawn path can skip it (card 1904). */
  bossHold: (opts: O) => string | null;
}

/** The door's gate: a start the restart holds is recorded and refused before spawns.begin;
 *  a user hire or manual respawn, and any start with no hive identity, goes through. */
export function admitSpawn<O extends GateOpts, W>(opts: O, owner: W | null, deps: GateDeps<O, W>): { error: string; reason: 'boss-pty-held' | 'spawn-held'; release?: undefined } | { error?: undefined; release: () => void } {
  const bossHold = deps.bossHold(opts);
  if (bossHold) return { error: bossHold, reason: 'boss-pty-held' };
  const startId = opts.hive?.id;
  if (startId && !opts.userStart) {
    const hold = spawnHeldByRestart(deps.state(), { hasMail: deps.hasMail(startId), cards: deps.cards(startId) });
    if (hold) {
      deps.held.hold(opts, owner);
      return { error: hold, reason: 'spawn-held' };
    }
  }
  return { release: deps.begin(startId ?? opts.id) };
}
