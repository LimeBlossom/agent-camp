/** Card 857: every way Camp quits, so log.jsonl tells a drained restart from one that bypassed the drain. */
export const QUIT_VIAS = ['close', 'close-now', 'window-all-closed', 'signal', 'external-restart', 'restart'] as const;
export type QuitVia = typeof QUIT_VIAS[number];

/** Logs camp-quit with its via, then tears down. A failed log line never blocks the quit. */
export function createCampQuit(deps: { log: (e: Record<string, unknown>) => void; teardown: () => void }): (via: QuitVia) => void {
  return (via) => {
    try { deps.log({ kind: 'camp-quit', via }); } catch { /* the quit still runs */ }
    deps.teardown();
  };
}
