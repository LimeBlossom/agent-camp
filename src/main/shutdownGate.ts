/** The lane hold a pending or running shutdown takes (HiveManager). */
export interface ShutdownGateHive {
  holdGateDrain(owner: 'shutdown'): void;
  releaseGateDrain(owner: 'shutdown'): void;
}

/** "Shut down now" while a gate runs becomes the pending shutdown, which waits for the gate with work going on (card 914). */
export function shutdownNowRoute(f: { force: boolean; gates: readonly string[] }): 'pending' | 'now' {
  return !f.force && f.gates.length ? 'pending' : 'now';
}

/** A shutdown gets the restart's guarantee through the restart's own tool drain (RestartResumer.drainTools: open tool calls
 *  up to DRAIN_CAP_MS): no batch gate starts once it is pending, and the switch waits for the one in flight before it fires. The hold is one owner, so holding twice (pending, then the wrap-up) is harmless; cancel or a
 *  failed fire releases it, and a completed quit never does. */
export function createShutdownGate<V>(hive: ShutdownGateHive, drainTools: (startedAtMs: number, isCancelled: () => boolean) => Promise<V>) {
  return {
    hold: (): void => hive.holdGateDrain('shutdown'),
    release: (): void => hive.releaseGateDrain('shutdown'),
    /** The restart-pending switch ended: its hold goes, unless the shutdown has fired, whose own cancel releases it. */
    releasePending: (shutdownRunning: () => boolean): void => { if (!shutdownRunning()) hive.releaseGateDrain('shutdown'); },
    /** Resolves once the tool drain is ready; a force shutdown skips the wait. */
    drain: (force: boolean, isCancelled: () => boolean): Promise<V | null> => (force ? Promise.resolve(null) : drainTools(Date.now(), isCancelled))
  };
}
