import type { StartSample } from './startSample';

/**
 * Startup watchdog for PTY agents: a spawned process that never fires SessionStart is a hung start
 * (live 2026-12-05: spawn, then no hook event for 13 minutes). On the first stall for a card the
 * evidence is saved (scrollback, process state), a `spawn-stalled` row is logged and the agent is
 * restarted once; a second stall on the same card mails the Boss with the evidence path instead of
 * looping. Also rate-limits the `spawn-refused` rows so a refused wake retried every minute logs once
 * per distinct reason. Pure over `SpawnStallDeps`; main/index.ts wires it to the PTY manager and hive.
 */

/** Minutes without SessionStart before a spawned agent counts as stalled; the `spawnStallMs` timing (timings.ts) overrides it. */
export const SPAWN_STALL_DEFAULT_MIN = 3;

/** A start still working, or held back by a loaded machine, is looked at again every third of the threshold, up to
 *  this many thresholds after the spawn. Then it is stalled whatever it is doing. The longest start seen to succeed
 *  (571 s, log.jsonl to 12-23) is inside five 3-minute thresholds. */
export const SPAWN_STALL_CEILING_FACTOR = 5;
const CHECKS_PER_THRESHOLD = 3;
/** Progress since the last look: CPU for this share of the time (an idle CLI measured 2.6% of one core), or this much read. */
const PROGRESS_CPU_SHARE = 0.05;
const PROGRESS_READ_BYTES = 1024 * 1024;

/** Providers whose hook bridge posts SessionStart (hive.ts installs it for these); the others, e.g. agy, never do, so a healthy one must not be restarted. */
const SESSION_START_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex', 'gemini', 'grok']);
export function providerEmitsSessionStart(provider: string): boolean { return SESSION_START_PROVIDERS.has(provider); }

export interface StallEvidence {
  agentId: string;
  ptyId: string;
  card: string;
  attempt: number;
  spawnedAt: number;
  stalledAt: number;
}

export interface SpawnStallDeps {
  now(): number;
  /** Timer seam: returns a cancel function. */
  schedule(fn: () => void, ms: number): () => void;
  /** Still the live PTY of this agent (false when it exited or was replaced). */
  isLive(agentId: string, ptyId: string): boolean;
  /** CPU time and disk bytes of the PTY's process tree; null when unreadable. */
  sample(agentId: string, ptyId: string): StartSample | null;
  machineLoaded(): boolean;
  /** Save scrollback and process state; returns the file written. */
  saveEvidence(e: StallEvidence): string;
  log(row: Record<string, unknown>): void;
  /** Kill the stalled session and start a fresh one. */
  restart(agentId: string, reason: string, spawnedAt: number): void;
  mailBoss(agentId: string, subject: string, body: string): void;
}

interface Armed { ptyId: string; card: string; spawnedAt: number; thresholdMs: number; base: StartSample | null; slowLogged: boolean; cancel: () => void }

export class SpawnStallWatch {
  private armed = new Map<string, Armed>();
  /** Stalls seen per `agent|card`; cleared by that agent's next SessionStart. */
  private stalls = new Map<string, number>();
  /** When each agent's last start reached SessionStart. */
  private readyAtById = new Map<string, number>();
  private refused = new Map<string, string>();
  private refusedAt = new Map<string, { reason: string; at: number }>();
  /** When each agent last spawned; kept after SessionStart so a restart can tell "spawned" from "never spawned". */
  private spawnedAtById = new Map<string, { at: number; ptyId: string }>();
  /** Spawns inside the spawn door per agent (before a PTY exists), so a slow spawn reads as in flight. */
  private inFlightById = new Map<string, number>();
  constructor(private deps: SpawnStallDeps) {}

  /** A spawn entered the door; the returned release runs once when it returns or throws. */
  spawnBegan(agentId: string): () => void {
    this.inFlightById.set(agentId, (this.inFlightById.get(agentId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.inFlightById.get(agentId) ?? 1) - 1;
      if (n <= 0) this.inFlightById.delete(agentId); else this.inFlightById.set(agentId, n);
    };
  }

  spawnsInFlight(agentId: string): number { return this.inFlightById.get(agentId) ?? 0; }

  spawnInFlight(agentId: string): boolean { return this.inFlightById.has(agentId); }

  /** A PTY for the agent just spawned for `card` (empty string when it has no open card). */
  spawned(agentId: string, ptyId: string, card: string, thresholdMs: number): void {
    this.armed.get(agentId)?.cancel();
    const spawnedAt = this.deps.now();
    this.spawnedAtById.set(agentId, { at: spawnedAt, ptyId });
    const a: Armed = { ptyId, card, spawnedAt, thresholdMs, base: null, slowLogged: false, cancel: () => {} };
    this.armed.set(agentId, a);
    // The baseline is taken one step before the threshold, so the threshold judges recent work, not the launch.
    const step = thresholdMs / CHECKS_PER_THRESHOLD;
    a.cancel = this.deps.schedule(() => {
      a.base = this.deps.sample(agentId, ptyId);
      a.cancel = this.deps.schedule(() => this.expire(agentId, ptyId), step);
    }, thresholdMs - step);
  }

  /** The agent's CLI is still starting: no SessionStart yet and not given up on. */
  starting(agentId: string): boolean { return this.armed.has(agentId); }

  readyAt(agentId: string): number | undefined { return this.readyAtById.get(agentId); }

  sessionStarted(agentId: string): void {
    this.readyAtById.set(agentId, this.deps.now());
    const a = this.armed.get(agentId);
    if (!a) return;
    a.cancel();
    this.armed.delete(agentId);
    this.stalls.delete(`${agentId}|${a.card}`);
  }

  /** The PTY exited by itself: nothing left to watch. */
  exited(agentId: string, ptyId: string): void {
    const a = this.armed.get(agentId);
    if (a && a.ptyId === ptyId) { a.cancel(); this.armed.delete(agentId); }
    // A spawn whose PTY is gone is not "still starting"; a newer spawn (other ptyId) keeps its record.
    if (this.spawnedAtById.get(agentId)?.ptyId === ptyId) this.spawnedAtById.delete(agentId);
  }

  /** Log a refused spawn once per agent and reason until the agent spawns or the reason changes.
   *  `audited`: the refusing site already wrote its own row, so this records the refusal but writes none. */
  refusedSpawn(agentId: string, reason: string, opts: { audited?: boolean } = {}): void {
    this.refusedAt.set(agentId, { reason, at: Date.now() });
    if (this.refused.get(agentId) === reason) return;
    this.refused.set(agentId, reason);
    if (opts.audited) return;
    this.deps.log({ kind: 'spawn-refused', agentId, reason });
  }

  spawnAccepted(agentId: string): void { this.refused.delete(agentId); this.refusedAt.delete(agentId); }

  /** The reason of a spawn refused for `agentId` at or after `sinceMs`, else null (also when logged earlier and deduped). */
  lastRefusal(agentId: string, sinceMs: number): string | null {
    const r = this.refusedAt.get(agentId);
    return r && r.at >= sinceMs ? r.reason : null;
  }

  /** A spawn was recorded for `agentId` at or after `sinceMs`. */
  spawnedSince(agentId: string, sinceMs: number): boolean {
    const s = this.spawnedAtById.get(agentId);
    return s !== undefined && s.at >= sinceMs;
  }

  /** A start inside the ceiling that worked since the last look, or runs on a loaded machine, gets another step. */
  private stillStarting(agentId: string, a: Armed): boolean {
    const step = a.thresholdMs / CHECKS_PER_THRESHOLD;
    const age = this.deps.now() - a.spawnedAt;
    if (age + step > a.thresholdMs * SPAWN_STALL_CEILING_FACTOR) return false;
    const now = this.deps.sample(agentId, a.ptyId);
    const worked = !!now && !!a.base
      && (now.cpuMs - a.base.cpuMs >= step * PROGRESS_CPU_SHARE || now.readBytes - a.base.readBytes >= PROGRESS_READ_BYTES);
    const why = worked ? 'progress' : this.deps.machineLoaded() ? 'load' : null;
    if (!why) return false;
    a.base = now;
    if (!a.slowLogged) {
      a.slowLogged = true;
      this.deps.log({ kind: 'spawn-slow', agentId, ptyId: a.ptyId, ...(a.card ? { card: a.card } : {}), why, minutes: Math.round(age / 60_000) });
    }
    a.cancel = this.deps.schedule(() => this.expire(agentId, a.ptyId), step);
    return true;
  }

  private expire(agentId: string, ptyId: string): void {
    const a = this.armed.get(agentId);
    if (!a || a.ptyId !== ptyId) return;
    if (this.deps.isLive(agentId, ptyId) && this.stillStarting(agentId, a)) return;
    this.armed.delete(agentId);
    // Closed or replaced on purpose (teardown, restart): not a stalled start, and nothing to restart.
    if (!this.deps.isLive(agentId, ptyId)) return;
    const key = `${agentId}|${a.card}`;
    const attempt = (this.stalls.get(key) ?? 0) + 1;
    this.stalls.set(key, attempt);
    const stalledAt = this.deps.now();
    let file = '';
    try { file = this.deps.saveEvidence({ agentId, ptyId, card: a.card, attempt, spawnedAt: a.spawnedAt, stalledAt }); }
    catch (e) { file = `evidence not saved: ${e instanceof Error ? e.message : String(e)}`; }
    const minutes = Math.round((stalledAt - a.spawnedAt) / 60_000);
    const base = { agentId, ptyId, ...(a.card ? { card: a.card } : {}), attempt, minutes, evidence: file };
    if (attempt === 1) {
      this.deps.log({ kind: 'spawn-stalled', ...base, action: 'restart' });
      this.deps.restart(agentId, `Spawned but no SessionStart in ${minutes} min; evidence ${file}`, a.spawnedAt);
      return;
    }
    this.deps.log({ kind: 'spawn-stalled', ...base, action: 'mail-boss' });
    this.deps.mailBoss(agentId, `${agentId}: session start stalled twice`,
      `${agentId} spawned for ${a.card || 'no card'} and fired no SessionStart within ${minutes} min, a second time after one restart. Not restarting again. Evidence (scrollback, process state): ${file}`);
  }
}
