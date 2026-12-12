// The spawn door's two outcome wirings, pulled out of index.ts so the tests can drive the logic directly.
import { agentsToRestoreAfterRefusedSpawn, rosterIdsOf } from '../shared/dormantWake';
import { providerEmitsSessionStart } from './spawnStall';

export interface DormancyAgent { dormant?: boolean; archived?: boolean; isGod?: boolean }

/** After a pooled spawn that left no PTY behind, puts the never-started agent back to dormant when its roster
 *  says it is restorable. Anything else (a PTY came up, the spawn was not pooled) leaves dormancy alone. */
export function restoreDormancyAfterRefusedSpawn(a: {
  pooled: boolean;
  id: string | undefined;
  hasPty: boolean;
  agent: DormancyAgent | undefined;
  restorable: unknown;
  setDormancy: (r: { dormant: string[]; archived: string[] }) => void;
}): void {
  if (!a.pooled || !a.id || a.hasPty) return;
  const restore = agentsToRestoreAfterRefusedSpawn(a.id, a.agent, { live: false, restorable: rosterIdsOf(a.restorable).includes(a.id) });
  if (restore.dormant.length) a.setDormancy(restore);
}

export interface SpawnOutcomeWatch {
  refusedSpawn(id: string, error: string): void;
  spawnAccepted(id: string): void;
  spawned(id: string, agentSpawnId: string, cardId: string, spawnStallMs: number): void;
}

/** Reports one spawn's outcome to the stall watch: a refusal, or an accepted spawn with a PTY, and the
 *  watchdog arms only when the provider's hook bridge emits SessionStart. The card and timing are read lazily. */
export function reportSpawnOutcome(watch: SpawnOutcomeWatch, a: {
  id: string;
  ok: boolean;
  error?: string;
  hasPty: boolean;
  provider: string;
  agentSpawnId: string;
  cardId: () => string;
  spawnStallMs: () => number;
}): void {
  if (!a.ok) { watch.refusedSpawn(a.id, a.error ?? 'refused'); return; }
  if (!a.hasPty) return;
  watch.spawnAccepted(a.id);
  if (providerEmitsSessionStart(a.provider)) watch.spawned(a.id, a.agentSpawnId, a.cardId(), a.spawnStallMs());
}
