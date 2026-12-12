/** One IPC per tick for the renderer's wake-mode reads (card 1896): the ids in, one mode per id out. Pure, so the
 *  batch is tested without Electron; index.ts passes its own wakeModeFor. */
export type WakeModeValue = 'normal' | 'closing' | 'skip';

/** Largest batch main accepts: a tick is at most every live agent. */
export const WAKE_MODE_BATCH_MAX = 200;

export function wakeModeBatch(ids: unknown, modeOf: (id: string) => WakeModeValue): Record<string, WakeModeValue> {
  if (!Array.isArray(ids)) return {};
  const out: Record<string, WakeModeValue> = {};
  for (const id of ids.slice(0, WAKE_MODE_BATCH_MAX)) {
    if (typeof id !== 'string' || !id || id in out) continue;
    out[id] = modeOf(id);
  }
  return out;
}
