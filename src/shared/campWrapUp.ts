/**
 * The restart banner's own signal: Camp is waiting on a wrap-up before it restarts or shuts down.
 * Deliberately not the pending-restart state, which holds new work and wakes; this one only draws.
 */
export interface CampWrapUp {
  kind: 'restart' | 'shutdown';
  /** False for an install restart (tools/camp-restart), which Camp cannot call off. */
  cancellable: boolean;
}

/** `wrapUp` follows the running camp shutdown, `external` the drain of an install restart. */
export function createCampWrapUp(changed: (state: CampWrapUp | null) => void) {
  let label: CampWrapUp['kind'] | undefined;
  let external = false;
  const state = (): CampWrapUp | null => {
    if (label) return { kind: label, cancellable: true };
    return external ? { kind: 'restart', cancellable: false } : null;
  };
  return {
    state,
    wrapUp(next: CampWrapUp['kind'] | undefined): void { label = next; changed(state()); },
    external(on: boolean): void { external = on; changed(state()); }
  };
}

export function wrapUpBanner(wrapUp: CampWrapUp | null): { title: string; text: string; cancelLabel: string | null } | null {
  if (!wrapUp) return null;
  const restart = wrapUp.kind === 'restart';
  const text = !wrapUp.cancellable
    ? 'An install restart is waiting for merge tests in flight to finish.'
    : restart ? 'Agents are wrapping up; Camp restarts once they are done.' : 'Agents are wrapping up; Camp shuts down once they are done.';
  return {
    title: restart ? 'Restart pending' : 'Shutdown pending',
    text,
    cancelLabel: wrapUp.cancellable ? (restart ? 'Cancel restart' : 'Cancel shutdown') : null
  };
}
