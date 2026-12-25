/**
 * Respawn a live agent on a chosen provider/model. The restart itself is the usage-limit
 * switch (index.ts: handoff, hive:limitSwitchDue, hive:limitSwitch, then the renderer
 * sleeps and wakes the card), so the card, inbox and handoff behave exactly as they do
 * when the balancer moves an agent. This file adds what a deliberate switch needs on top:
 * wait for a quiet terminal, store the choice as the agent's engine and persisted pin, so
 * the balancer does not move the agent straight back. Only that path writes a persisted
 * pin: pins are Lime's (ruling 2026-11-26); an automatic restart uses restartOn. Pure over `ModelSwitchDeps`.
 */
import { entryLabel, sameEntry, type AgentModelEntry } from '../shared/modelBalance';

/** An unanswered restart proposal is sent again after this long (the limit path's own interval). */
export const SWITCH_RESEND_MS = 60_000;

export interface SwitchAgentView {
  id: string;
  name: string;
  isGod: boolean;
  current: AgentModelEntry;
  /** The agent's normal-card tier walk; its entries carry the camp caps. */
  walk: AgentModelEntry[];
  /** Has a running terminal to restart. */
  live: boolean;
}

export interface ModelSwitchDeps {
  /** Why an entry may not run for this agent at all; null when it may. */
  exclusion?(id: string, e: AgentModelEntry): string | null;
  now(): number;
  agent(id: string): SwitchAgentView | null;
  /** The terminal has stopped producing output. */
  quiet(id: string): boolean;
  /** The agent's turn has ended (Stop seen, nothing since). A fresh card restart waits for it as well as a quiet
   *  terminal, since a long silent command or think is quiet mid-turn (card 2478: never kill mid-turn). */
  atRest?(id: string): boolean;
  closing(): boolean;
  /** Entries this agent can run on: the camp tier entries it can run plus every launchable model. */
  choices(id: string): AgentModelEntry[];
  /** Store Lime's chosen entry as the agent's engine and its persisted pin. */
  persistPin(id: string, entry: AgentModelEntry): void;
  /** Store an entry as the agent's engine, leaving its persisted pin alone. */
  persistEngine(id: string, entry: AgentModelEntry): void;
  /** The pin persisted for the agent, which applies again once its entry has room. */
  storedPin?(id: string): AgentModelEntry | null;
  /** Clear the agent's persisted pin (restorePin, when there was none before the failed switch). */
  clearStoredPin?(id: string): { ok: boolean; error?: string };
  /** Write the handoff and ask the renderer to restart the agent; false when it could not start.
   *  `why.repick`: the fresh start walks its tiers, so `to` is not where it lands. */
  restart(id: string, from: string, to: string, why?: { reason: string; repick: boolean }): Promise<boolean>;
  ledger(event: Record<string, unknown>): void;
  /** The queue changed for `id`: open windows re-read `queuedPick`. */
  queueChanged?(id: string): void;
  /** Why a pin to `entry` may not be set for `id` now (shared/cardSteps.ts reservedPinError), or null. */
  pinRefusal?(id: string, entry: AgentModelEntry): string | null | undefined;
}

export type SwitchResult =
  | { ok: true; state: 'pending' | 'switching' | 'applied'; from: string; to: string; noop?: boolean; /** Stored, but the restart reported it could not start; it stays queued. */ restartFailed?: boolean }
  | { ok: false; code: 'unknown-agent' | 'unknown-entry' | 'boss-unconfirmed' | 'reserved' | 'excluded'; error: string };

export interface SwitchStatus { to: string; state: 'pending' | 'switching' }

interface Queued { entry: AgentModelEntry; reason: string; confirmBoss: boolean; stored?: boolean; proposedAt?: number; fresh?: boolean; logged?: boolean; repick?: boolean }

/** Session: a deliberate switch this run. fresh-restart: held for one fresh start. stored: roster.json / godPin. */
export type PinSource = 'session' | 'fresh-restart' | 'stored';

export function createModelSwitcher(deps: ModelSwitchDeps) {
  /** Every add and removal tells the windows, so no queue path can leave them showing a stale pick. */
  const queue = new (class extends Map<string, Queued> {
    set(id: string, q: Queued): this { super.set(id, q); deps.queueChanged?.(id); return this; }
    delete(id: string): boolean { const had = super.delete(id); if (had) deps.queueChanged?.(id); return had; }
  })();
  const pins = new Map<string, AgentModelEntry>();
  /** Pins set by a fresh restart: they hold only that restart's own fresh start. */
  const oneShot = new Set<string>();
  const setPin = (id: string, entry: AgentModelEntry, once = false): void => {
    pins.set(id, entry);
    if (once) oneShot.add(id); else oneShot.delete(id);
  };

  const status = (id: string): SwitchStatus | null => {
    const q = queue.get(id);
    return q ? { to: entryLabel(q.entry), state: q.proposedAt === undefined ? 'pending' : 'switching' } : null;
  };

  /** The pick still waiting for its quiet point, which the stored pin does not show yet. */
  const queuedPick = (id: string): AgentModelEntry | null => {
    const q = queue.get(id);
    return q && !q.stored ? q.entry : null;
  };

  /** Clearing the pin drops the pick too. A stored switch or a fresh restart still waiting stays queued. */
  const cancelPick = (id: string): boolean => !!queuedPick(id) && queue.delete(id);

  /** Store, pin and record the switch, then restart a live agent. Returns the state it reached. */
  async function apply(id: string, q: Queued): Promise<'pending' | 'switching' | 'applied'> {
    const a = deps.agent(id);
    if (!a) { queue.delete(id); return 'applied'; }
    const from = entryLabel(a.current);
    const to = entryLabel(q.entry);
    if (!q.stored) {
      q.stored = true;
      deps.persistPin(id, q.entry);
      setPin(id, q.entry);
      deps.queueChanged?.(id);
      deps.ledger({ kind: 'model-switch', agentId: id, chosen: to, previous: from, changed: true, reason: q.reason, state: a.live ? 'restart' : 'next-wake' });
    }
    if (q.fresh && !q.logged) {
      q.logged = true;
      deps.ledger({ kind: 'model-switch', agentId: id, chosen: to, previous: from, changed: false, reason: q.reason, state: a.live ? 'restart' : 'next-wake' });
    }
    if (!a.live) { queue.delete(id); return 'applied'; }
    if (!(await deps.restart(id, from, to, { reason: q.reason, repick: q.repick === true }))) {
      // Stored, but the restart did not start: keep it queued and try again next tick.
      q.proposedAt = undefined;
      return 'pending';
    }
    q.proposedAt = deps.now();
    return 'switching';
  }

  /** Whether a queued switch may be applied now. */
  const ready = (id: string, fresh = false): boolean => !deps.closing() && deps.quiet(id) && (!fresh || (deps.atRest?.(id) ?? true));

  async function switchAgentModel(
    agentId: string, entry: AgentModelEntry, reason: string, opts: { confirmBoss?: boolean } = {}
  ): Promise<SwitchResult> {
    const a = deps.agent(agentId);
    if (!a) return { ok: false, code: 'unknown-agent', error: 'unknown agent' };
    if (a.isGod && !opts.confirmBoss) return { ok: false, code: 'boss-unconfirmed', error: 'switching the Boss needs confirmation' };
    const why = deps.exclusion?.(agentId, entry);
    if (why) return { ok: false, code: 'excluded', error: `${entryLabel(entry)} is refused for ${a.name}: ${why}` };
    const chosen = deps.choices(agentId).find((e) => sameEntry(e, entry));
    if (!chosen) return { ok: false, code: 'unknown-entry', error: `${entryLabel(entry)} is not available for this agent` };
    const refused = deps.pinRefusal?.(agentId, chosen);
    if (refused) return { ok: false, code: 'reserved', error: refused };
    const from = entryLabel(a.current);
    const to = entryLabel(chosen);
    if (sameEntry(a.current, chosen)) {
      const pinned = a.walk.find((e) => sameEntry(e, chosen)) ?? chosen;
      deps.persistPin(agentId, pinned);
      setPin(agentId, pinned);
      queue.delete(agentId);
      return { ok: true, state: 'applied', from, to, noop: true };
    }
    const q: Queued = { entry: chosen, reason, confirmBoss: opts.confirmBoss === true };
    if (a.live) {
      queue.set(agentId, q);
      if (!ready(agentId)) return { ok: true, state: 'pending', from, to };
    }
    const state = await apply(agentId, q);
    return { ok: true, state, from, to, ...(a.live && state === 'pending' ? { restartFailed: true } : {}) };
  }

  /** Undo a switch that failed after it stored its pin: drop the queued restart and put `entry` (the pin
   *  saved before the switch, null for none) back. No `choices` check: a stored pin was valid when it was set. */
  function restorePin(id: string, entry: AgentModelEntry | null): { ok: boolean; error?: string } {
    if (!deps.agent(id)) return { ok: false, error: 'unknown agent' };
    queue.delete(id);
    if (!entry) {
      clearPin(id);
      return deps.storedPin?.(id) ? deps.clearStoredPin?.(id) ?? { ok: false, error: 'the pin could not be cleared' } : { ok: true };
    }
    const stored = deps.storedPin?.(id);
    if (!stored || !sameEntry(stored, entry)) deps.persistPin(id, entry);
    setPin(id, entry);
    return { ok: true };
  }

  /** Respawn the agent in a fresh session: the same restart a switch uses (handoff, quiet
   *  point, renderer sleep and wake), with nothing stored. The current entry is pinned for
   *  that restart's own fresh start only, so a later card still walks its tiers; with
   *  `repick` (the card's step changed kind) nothing is held and the fresh start walks. */
  async function freshRestart(agentId: string, reason: string, opts: { repick?: boolean; now?: boolean } = {}): Promise<SwitchResult> {
    const a = deps.agent(agentId);
    if (!a) return { ok: false, code: 'unknown-agent', error: 'unknown agent' };
    const from = entryLabel(a.current);
    if (opts.repick) { if (oneShot.has(agentId)) clearPin(agentId); }
    else setPin(agentId, a.walk.find((e) => sameEntry(e, a.current)) ?? a.current, true);
    const q: Queued = { entry: a.current, reason, confirmBoss: false, stored: true, fresh: true, ...(opts.repick ? { repick: true } : {}) };
    if (a.live) {
      queue.set(agentId, q);
      // `now`: the session cannot work (no camp tools), so there is no quiet moment worth waiting for.
      if (opts.now ? deps.closing() : !ready(agentId, true)) return { ok: true, state: 'pending', from, to: from };
    }
    return { ok: true, state: await apply(agentId, q), from, to: from };
  }

  /** A fresh restart still waiting for its quiet point walks the tiers instead of holding the entry it was queued on. */
  function repickQueued(agentId: string): void {
    const q = queue.get(agentId);
    if (!q?.fresh || q.proposedAt !== undefined) return;
    q.repick = true;
    if (oneShot.has(agentId)) clearPin(agentId);
  }

  /** Apply queued switches whose terminal has gone quiet; send unanswered proposals again. */
  async function tick(): Promise<void> {
    for (const [id, q] of [...queue]) {
      // Cancelled or replaced while an earlier agent's restart was awaited.
      if (queue.get(id) !== q) continue;
      const a = deps.agent(id);
      if (!a || !a.live) { queue.delete(id); continue; }
      if (q.proposedAt !== undefined) {
        if (deps.now() - q.proposedAt >= SWITCH_RESEND_MS && !deps.closing()) await apply(id, q);
      } else if (ready(id, !!q.fresh)) await apply(id, q);
    }
  }

  /** The restart happened (or the agent is gone): the switch is no longer in flight. */
  function completed(id: string): void { queue.delete(id); }

  /** A timed-out restart has no fresh session to consume its one-shot pin. */
  function failed(id: string): void {
    completed(id);
    if (oneShot.has(id)) clearPin(id);
  }

  /** The entry pinned for `id` while `usable` says it has room, and where the pin came from.
   *  A session pin lapses when it has none, a fresh-restart pin after this call; the
   *  persisted one stays and applies again after its reset. */
  function pinned(id: string, usable: (e: AgentModelEntry) => boolean): { entry: AgentModelEntry; source: PinSource } | null {
    const p = pins.get(id);
    const ok = !!p && usable(p);
    const source: PinSource = oneShot.has(id) ? 'fresh-restart' : 'session';
    if (!ok || oneShot.has(id)) { pins.delete(id); oneShot.delete(id); }
    if (ok) return { entry: p!, source };
    const stored = deps.storedPin?.(id);
    return stored && usable(stored) ? { entry: stored, source: 'stored' } : null;
  }

  function pinnedEntry(id: string, usable: (e: AgentModelEntry) => boolean): AgentModelEntry | null {
    return pinned(id, usable)?.entry ?? null;
  }

  /** An automatic restart onto `entry` (restart_agent's tier walk successor): store it as
   *  the engine and hold it for that restart's own fresh start only; never a persisted pin. */
  function restartOn(id: string, entry: AgentModelEntry): void {
    deps.persistEngine(id, entry);
    setPin(id, entry, true);
  }

  /** Drop the session pin, as clearing the persisted one does. */
  function clearPin(id: string): void { pins.delete(id); oneShot.delete(id); }

  return { switchAgentModel, restorePin, freshRestart, repickQueued, tick, completed, failed, status, queuedPick, cancelPick, pinned, pinnedEntry, restartOn, clearPin };
}

export type ModelSwitcher = ReturnType<typeof createModelSwitcher>;
