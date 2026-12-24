// Card 2410: engines that did not answer. Overnight 12-08 Camp spent ~3.5 h nudging sessions on engines that were
// out; a failed first turn or a failed agy probe now holds the engine so the next pick lands on one that works.
import type { EngineId } from './engineChoice';

/** A worker session with no model output by this long after its start is an engine failure. Past the spawn-stall
 *  window (no SessionStart), well before the stall ladder's 10-minute nudge rung. */
export const FIRST_TURN_MS = 5 * 60_000;
/** First cooldown of a failed engine. Past it ONE worker is let through as the trial; a failed trial doubles the
 *  cooldown, an answer from the engine ends the hold for everyone. */
export const ENGINE_FAILURE_HOLD_MS = 30 * 60_000;
/** Ceiling of the doubled cooldown. */
export const ENGINE_FAILURE_HOLD_MAX_MS = 4 * 60 * 60_000;
/** How long a trial worker holds the trial slot before another worker may take it. */
export const ENGINE_TRIAL_MS = 2 * FIRST_TURN_MS;
/** One agy CLI runs both, so a failure on one is a failure on each. */
export const AGY_ENGINES: readonly EngineId[] = ['agy', 'agy-claude'];
const isAgy = (e: string): boolean => (AGY_ENGINES as readonly string[]).includes(e);

/** A probe error that says the agy CLI itself is down (never started, or never reached its prompt), as opposed to
 *  one from an agy that ran but whose quota panel could not be read. */
export function agyProbeEngineDown(error: string | null | undefined): boolean {
  return !!error && (error.startsWith('agy did not reach its prompt') || error.startsWith('could not start agy'));
}

export interface FirstTurnFacts {
  sessionAtMs: number;
  /** When the CLI reached SessionStart; a slow start's window runs from there, not from the spawn. */
  readyAtMs?: number;
  /** Last model output (token growth) for the agent; at or before sessionAtMs means none in this session. */
  activityAt: number;
  nowMs: number;
  /** Has an open card to work. */
  pending: boolean;
  isBoss: boolean;
  /** The limit path owns a quota-held or switching session. */
  quotaBlocked: boolean;
  switchPending?: boolean;
  windowMs?: number;
}

/** Judges each session's first turn once: 'answered' on its first model output, 'failed' when a worker with a card
 *  gave none by the window, null otherwise (and on every later check of the same session). */
export class FirstTurnWatch {
  private judged = new Map<string, number>();
  settled(agentId: string, sessionAtMs: number): boolean {
    return this.judged.get(agentId) === sessionAtMs;
  }
  check(agentId: string, f: FirstTurnFacts): 'answered' | 'failed' | null {
    if (this.settled(agentId, f.sessionAtMs)) return null;
    if (f.activityAt > f.sessionAtMs) { this.judged.set(agentId, f.sessionAtMs); return 'answered'; }
    if (f.nowMs - Math.max(f.sessionAtMs, f.readyAtMs ?? 0) < (f.windowMs ?? FIRST_TURN_MS)) return null;
    this.judged.set(agentId, f.sessionAtMs);
    return !f.isBoss && f.pending && !f.switchPending && !f.quotaBlocked ? 'failed' : null;
  }
}

/** Engine holds: per worker for the `engineHoldMs` timing after a failed session, and for every agent while the latest
 *  agy probe says the CLI is down. Logs one engine-unavailable row per engine per outage. */
interface Breaker { until: number; failures: number; trialAgent?: string; trialUntil?: number }
/** What survives a Camp restart: the breakers, so a relaunch does not send workers back onto a silent engine. */
export interface EngineOutageStore { load(): unknown; save(state: Record<string, Breaker>): void }

export class EngineOutages {
  private holds = new Map<string, Map<string, number>>();
  /** Per engine, across workers: closed only by an answer from a session on that engine. */
  private breakers = new Map<string, Breaker>();
  private probeDown: string | null = null;
  /** `agent|engine` -> when a silent first turn that was let off (the engine was answering others) stops counting. */
  private letOff = new Map<string, number>();
  /** Engines with an outage logged and not yet ended by an answer or a passing probe. */
  private open = new Set<string>();
  /** `usableEngines`: the engines a worker could be started on now, engine holds aside. */
  constructor(private deps: { log: (row: Record<string, unknown>) => void; persist?: EngineOutageStore; usableEngines?: (agentId: string, nowMs: number) => readonly string[]; holdMs?: () => number }) {
  }
  private hydrated = false;
  /** Read the saved breakers on first use: the hive root is not known when Camp builds this. */
  private hydrate(): void {
    if (this.hydrated) return;
    let saved: unknown;
    try { saved = this.deps.persist?.load(); } catch { return; }
    this.hydrated = true;
    if (saved && typeof saved === 'object') {
      for (const [engine, b] of Object.entries(saved as Record<string, Breaker>)) {
        if (b && typeof b.until === 'number' && typeof b.failures === 'number' && !this.breakers.has(engine)) this.breakers.set(engine, b);
      }
    }
  }
  private save(): void {
    try { this.deps.persist?.save(Object.fromEntries(this.breakers)); } catch { /* best-effort */ }
  }
  private openOutage(engine: string, reason: string, agentId?: string): void {
    if (this.open.has(engine)) return;
    this.open.add(engine);
    this.deps.log({ kind: 'engine-unavailable', engine, reason, ...(agentId ? { agentId } : {}) });
  }
  /** `answering`: another session on `engine` answered while this one was silent, so the fault is this start's and
   *  the worker keeps the engine. `once`: only the first time in a hold length, for a caller that would otherwise
   *  restart the same worker for ever. agy holds regardless. */
  workerFailed(agentId: string, engine: string, reason: string, nowMs: number, opts: { answering?: boolean; once?: boolean } = {}): void {
    this.hydrate();
    const holdMs = this.deps.holdMs?.() ?? ENGINE_FAILURE_HOLD_MS;
    const key = `${agentId}|${engine}`;
    if (opts.answering && !isAgy(engine) && !(opts.once && (this.letOff.get(key) ?? 0) > nowMs)) {
      if (opts.once) this.letOff.set(key, nowMs + holdMs);
      this.deps.log({ kind: 'engine-hold-skipped', engine, agentId, reason });
      return;
    }
    const engines = isAgy(engine) ? [...AGY_ENGINES] : [engine];
    const m = this.holds.get(agentId) ?? new Map<string, number>();
    for (const e of engines) {
      m.set(e, nowMs + holdMs);
      if (isAgy(e)) {
        const prev = this.breakers.get(e);
        // Workers that fail together inside one cooldown share it; only a failure past the cooldown (a trial) doubles.
        if (!prev || nowMs >= prev.until) {
          const failures = (prev?.failures ?? 0) + 1;
          const cooldown = Math.min(ENGINE_FAILURE_HOLD_MAX_MS, ENGINE_FAILURE_HOLD_MS * 2 ** (failures - 1));
          this.breakers.set(e, { until: nowMs + cooldown, failures });
        }
      }
      this.openOutage(e, reason, agentId);
    }
    this.holds.set(agentId, m);
    this.save();
  }
  /** Each agy-quota-probe row: a down CLI holds every agy engine; any other outcome lifts that hold. */
  agyProbe(row: { ok?: unknown; error?: unknown }, _nowMs: number): void {
    const err = row.ok === true ? null : typeof row.error === 'string' ? row.error : null;
    if (agyProbeEngineDown(err)) { this.probeDown = err; for (const e of AGY_ENGINES) this.openOutage(e, err as string); }
    else { this.probeDown = null; if (row.ok === true) for (const e of AGY_ENGINES) this.open.delete(e); }
  }
  /** A session answered on `engine`: its outage is over, so the next failure logs again. */
  answered(engine: string, _nowMs: number): void {
    this.hydrate();
    const engines = isAgy(engine) ? [...AGY_ENGINES] : [engine];
    let changed = false;
    for (const e of engines) {
      this.open.delete(e);
      changed = this.breakers.delete(e) || changed;
      for (const m of this.holds.values()) m.delete(e);
    }
    if (changed) this.save();
  }
  /** A worker's own hold steers it to another engine. With none to go to it would only sit out the cooldown, on an
   *  engine that may be answering everyone else, so then the hold does not apply. */
  private ownHoldApplies(agentId: string, engine: string, nowMs: number): boolean {
    const until = this.holds.get(agentId)?.get(engine);
    if (until === undefined || nowMs >= until) return false;
    const usable = this.deps.usableEngines?.(agentId, nowMs);
    if (!usable) return true;
    return usable.some((e) => e !== engine && nowMs >= (this.holds.get(agentId)?.get(e) ?? 0) && !this.blocksEveryone(agentId, e, nowMs));
  }
  blocks(agentId: string, engine: string | undefined, nowMs: number): boolean {
    if (!engine) return false;
    this.hydrate();
    return this.ownHoldApplies(agentId, engine, nowMs) || this.blocksEveryone(agentId, engine, nowMs);
  }
  /** The holds shared by all workers: a down agy CLI and an open breaker (whose trial worker alone may pass). */
  private blocksEveryone(agentId: string, engine: string, nowMs: number): boolean {
    if (this.probeDown && isAgy(engine)) return true;
    const b = this.breakers.get(engine);
    if (!b) return false;
    if (nowMs < b.until) return true;
    // Half-open: a query never claims the trial; only a session that really started (trialStarted) does.
    return !!b.trialAgent && b.trialAgent !== agentId && (b.trialUntil ?? 0) > nowMs;
  }
  /** A worker's session is running on `engine`: past the cooldown the first such worker holds the trial slot. */
  trialStarted(agentId: string, engine: string | undefined, nowMs: number, eligible: () => boolean = () => true): void {
    if (!engine) return;
    this.hydrate();
    const b = this.breakers.get(engine);
    if (!b || nowMs < b.until) return;
    if (b.trialAgent && b.trialAgent !== agentId && (b.trialUntil ?? 0) > nowMs) return;
    if (b.trialAgent === agentId && (b.trialUntil ?? 0) > nowMs) return;
    // Only a worker that could fail or answer holds the slot; a quota-blocked or idle one would stall the rest.
    if (!eligible()) return;
    b.trialAgent = agentId; b.trialUntil = nowMs + ENGINE_TRIAL_MS;
    this.save();
  }
}
