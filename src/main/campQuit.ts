import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

/** Card 857: every way Camp quits, so log.jsonl tells a drained restart from one that bypassed the drain. */
export const QUIT_VIAS = ['close', 'close-now', 'window-all-closed', 'signal', 'external-restart', 'restart'] as const;
export type QuitVia = typeof QUIT_VIAS[number];

/** Writes the row before returning. The hive's own log writes are queued, and a Camp that exits before the queue drains
 *  looks crashed to tools/camp-restart, which then starts a second Camp beside the planned replacement. */
export function quitLog(root: () => string | null | undefined): (e: Record<string, unknown>) => void {
  return (e) => {
    const dir = root();
    if (dir) appendFileSync(join(dir, 'log.jsonl'), JSON.stringify({ ts: Date.now(), ...e }) + '\n');
  };
}

/** Logs camp-quit with its via, then tears down. A failed log line never blocks the quit. */
export function createCampQuit(deps: { log: (e: Record<string, unknown>) => void; teardown: () => void }): (via: QuitVia) => void {
  return (via) => {
    try { deps.log({ kind: 'camp-quit', via }); } catch { /* the quit still runs */ }
    deps.teardown();
  };
}
