/** Which engine a fleet row reports for an agent that may be running a headless SDK wake. */
import { sameEntry, type AgentModelEntry } from '../shared/modelEntry';
import { engineFor } from './engineChoice';
import { holdReason, isQuotaHold, type HoldReason, type QuotaBlockState } from './quotaWatch';

/** The entry a headless SDK wake runs on: the Claude SDK, on the model it was given at wake start. */
export function sdkWakeEntry(model: string | undefined): AgentModelEntry {
  return { provider: 'claude', ...(model ? { model } : {}) };
}

/** A headless wake's entry, with the roster's entry at the moment the wake started (before any pick it made). */
export interface SdkWakeRecord { entry: AgentModelEntry; rosterAtStart: AgentModelEntry }

/** A live PTY session: the entry it was spawned on, and the model its inference later confirmed (a Claude sample). */
export interface LiveSessionModel { spawned?: AgentModelEntry; confirmedModel?: string }

/** The entry a live PTY session runs on, or undefined with no live session. The inference-confirmed model is what
 *  the session really runs (a Claude transcript sample), so it overrides the spawned model and provider. */
export function fleetSessionEntry(roster: AgentModelEntry, session: LiveSessionModel | undefined): AgentModelEntry | undefined {
  if (!session) return undefined;
  const spawned = session.spawned ?? roster;
  if (!session.confirmedModel) return spawned;
  return { provider: 'claude', model: session.confirmedModel };
}

/** The entry a fleet row reports: a running wake, else the live PTY session, else an ended wake until the roster
 *  changes (a headless wake never updates the roster), else the roster's default. */
export function fleetLiveEntry(wake: SdkWakeRecord | undefined, roster: AgentModelEntry, running: boolean, session?: AgentModelEntry): { entry: AgentModelEntry; onWake: boolean } {
  if (wake && running) return { entry: wake.entry, onWake: true };
  if (session) return { entry: session, onWake: false };
  const onWake = !!wake && sameEntry(wake.rosterAtStart, roster);
  return onWake && wake ? { entry: wake.entry, onWake } : { entry: roster, onWake: false };
}

/** A fleet row's engine and model (the reported entry) beside the roster's default, kept for anything that reads it. */
export function fleetEngineFields(entry: AgentModelEntry, roster: AgentModelEntry): { engine: string | null; model: string | null; defaultEngine: string | null; defaultModel: string | null } {
  return {
    engine: engineFor(entry.provider, entry.model) ?? null,
    model: entry.model ?? null,
    defaultEngine: engineFor(roster.provider, roster.model) ?? null,
    defaultModel: roster.model ?? null
  };
}

const NO_HOLD = { has: (): boolean => false };

/** Quota block of the reported entry. Holds keyed to the agent (a limit wait, a pending switch, a checkpoint
 *  restart, an antigravity refusal) belong to the PTY session on the roster engine, so a wake on another engine is
 *  judged against its own engine's exhaustion and limit hits only. */
export function fleetHoldReason(state: QuotaBlockState, onWake: boolean): HoldReason | null {
  if (!onWake) return holdReason(state);
  return holdReason({ ...state, checkpointRestarts: NO_HOLD, limitWaits: NO_HOLD, pendingSwitches: NO_HOLD, agyRefused: false });
}

/** Whether the reported entry is under a real provider limit; a switch or checkpoint restart is not one. */
export function fleetQuotaBlocked(state: QuotaBlockState, onWake: boolean): boolean {
  return isQuotaHold(fleetHoldReason(state, onWake));
}
