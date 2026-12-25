import { type RestartPhase, restartPhaseText } from './restartPendingStatus';

/**
 * The restart banner's own signal: Camp is waiting on a merge test or a wrap-up before it restarts or shuts down.
 * Deliberately not the pending-restart state, which holds new work and wakes; this one only draws.
 */
export interface CampWrapUp {
  kind: 'restart' | 'shutdown';
  /** False for an install restart (tools/camp-restart), which Camp cannot call off. */
  cancellable: boolean;
  /** Where a requested restart stands; absent for a shutdown's wrap-up. */
  phase?: RestartPhase;
}

/** `wrapUp` follows the running camp shutdown, `restart` a requested restart, `external` the drain of an install restart. */
export function createCampWrapUp(changed: (state: CampWrapUp | null) => void) {
  let label: CampWrapUp['kind'] | undefined;
  let phase: RestartPhase | undefined;
  let external = false;
  const state = (): CampWrapUp | null => {
    if (phase) return { kind: 'restart', cancellable: true, phase };
    if (label) return { kind: label, cancellable: true };
    return external ? { kind: 'restart', cancellable: false } : null;
  };
  return {
    state,
    wrapUp(next: CampWrapUp['kind'] | undefined): void { label = next; changed(state()); },
    restart(next: RestartPhase | undefined): void { phase = next; changed(state()); },
    external(on: boolean): void { external = on; changed(state()); }
  };
}

export function wrapUpBanner(wrapUp: CampWrapUp | null): { title: string; text: string; cancelLabel: string | null } | null {
  if (!wrapUp) return null;
  const restart = wrapUp.kind === 'restart';
  const text = wrapUp.phase && wrapUp.phase !== 'tools'
    ? restartPhaseText(wrapUp.phase)
    : !wrapUp.cancellable
    ? 'An install restart is waiting for the running merge test. Work goes on.'
    : restart ? 'Agents are wrapping up; Camp restarts once they are done.' : 'Agents are wrapping up; Camp shuts down once they are done.';
  return {
    title: restart ? 'Restart pending' : 'Shutdown pending',
    text,
    cancelLabel: wrapUp.cancellable ? (restart ? 'Cancel restart' : 'Cancel shutdown') : null
  };
}
