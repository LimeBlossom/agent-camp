// Card 2410: engines that did not answer. Overnight 12-08 Camp spent ~3.5 h nudging sessions on engines that were
// out; a failed first turn or a failed agy probe now holds the engine so the next pick lands on one that works.
import type { EngineId } from './engineChoice';

/** A worker session with no model output by this long after its start is an engine failure. Past the spawn-stall
 *  window (no SessionStart), well before the stall ladder's 10-minute nudge rung. */
export const FIRST_TURN_MS = 5 * 60_000;
/** How long a failed engine stays held for the worker it failed: outlasts a re-pick or two, then it is tried again. */
export const ENGINE_FAILURE_HOLD_MS = 30 * 60_000;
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
  /** Last model output (token growth) for the agent; at or before sessionAtMs means none in this session. */
  activityAt: number;
  nowMs: number;
  /** Has an open card to work. */
  pending: boolean;
  isBoss: boolean;
  /** Held at a usage limit or mid-switch: the limit path owns the session. */
  quotaBlocked: boolean;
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
    if (f.nowMs - f.sessionAtMs < (f.windowMs ?? FIRST_TURN_MS)) return null;
    this.judged.set(agentId, f.sessionAtMs);
    return !f.isBoss && f.pending && !f.quotaBlocked ? 'failed' : null;
  }
}

/** Engine holds: per worker for ENGINE_FAILURE_HOLD_MS after a failed session, and for every agent while the latest
 *  agy probe says the CLI is down. Logs one engine-unavailable row per engine per outage. */
export class EngineOutages {
  private holds = new Map<string, Map<string, number>>();
  private probeDown: string | null = null;
  /** Engines with an outage logged and not yet ended by an answer or a passing probe. */
  private open = new Set<string>();
  constructor(private deps: { log: (row: Record<string, unknown>) => void }) {}
  private openOutage(engine: string, reason: string, agentId?: string): void {
    if (this.open.has(engine)) return;
    this.open.add(engine);
    this.deps.log({ kind: 'engine-unavailable', engine, reason, ...(agentId ? { agentId } : {}) });
  }
  workerFailed(agentId: string, engine: string, reason: string, nowMs: number): void {
    const engines = isAgy(engine) ? [...AGY_ENGINES] : [engine];
    const m = this.holds.get(agentId) ?? new Map<string, number>();
    for (const e of engines) { m.set(e, nowMs + ENGINE_FAILURE_HOLD_MS); this.openOutage(e, reason, agentId); }
    this.holds.set(agentId, m);
  }
  /** Each agy-quota-probe row: a down CLI holds every agy engine; any other outcome lifts that hold. */
  agyProbe(row: { ok?: unknown; error?: unknown }, _nowMs: number): void {
    const err = row.ok === true ? null : typeof row.error === 'string' ? row.error : null;
    if (agyProbeEngineDown(err)) { this.probeDown = err; for (const e of AGY_ENGINES) this.openOutage(e, err as string); }
    else { this.probeDown = null; if (row.ok === true) for (const e of AGY_ENGINES) this.open.delete(e); }
  }
  /** A session answered on `engine`: its outage is over, so the next failure logs again. */
  answered(engine: string, _nowMs: number): void {
    if (isAgy(engine)) for (const e of AGY_ENGINES) this.open.delete(e); else this.open.delete(engine);
  }
  blocks(agentId: string, engine: string | undefined, nowMs: number): boolean {
    if (!engine) return false;
    if (this.probeDown && isAgy(engine)) return true;
    const until = this.holds.get(agentId)?.get(engine);
    return until !== undefined && nowMs < until;
  }
}
