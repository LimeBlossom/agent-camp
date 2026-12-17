/** The lane hold a pending or running shutdown takes (HiveManager). */
export interface ShutdownGateHive {
  holdGateDrain(owner: 'shutdown'): void;
  releaseGateDrain(owner: 'shutdown'): void;
}

/** A shutdown gets the restart's guarantee through the restart's own drain (RestartResumer.drain: the batch gate up to
 *  DRAIN_GATE_CAP_MS, open tool calls up to DRAIN_CAP_MS): no batch gate starts once it is pending, and the quit waits
 *  for the one in flight. The hold is one owner, so holding twice (pending, then the wrap-up) is harmless; cancel or a
 *  failed fire releases it, and a completed quit never does. */
export function createShutdownGate<V>(hive: ShutdownGateHive, restartDrain: (requestedAtMs: number, isCancelled: () => boolean) => Promise<V>) {
  return {
    hold: (): void => hive.holdGateDrain('shutdown'),
    release: (): void => hive.releaseGateDrain('shutdown'),
    /** The restart-pending switch ended: its hold goes, unless the shutdown has fired, whose own cancel releases it. */
    releasePending: (shutdownRunning: () => boolean): void => { if (!shutdownRunning()) hive.releaseGateDrain('shutdown'); },
    /** Resolves once the restart drain is ready; a force shutdown skips the wait. */
    drain: (force: boolean, isCancelled: () => boolean): Promise<V | null> => (force ? Promise.resolve(null) : restartDrain(Date.now(), isCancelled))
  };
}
