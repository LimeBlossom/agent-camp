/** The agent tile's line after a Boss or freeze interrupt (card task-20261207-boss-interrupt). */
import { formatLocalClock } from './localTime';

/** How long the tile shows the line; log.jsonl keeps the record. */
export const INTERRUPT_TILE_MS = 30 * 60_000;

export interface InterruptTileInfo {
  by: string;
  /** Display name of `by` (Boss, Camp, an agent name). */
  byName?: string;
  /** Epoch ms of the interrupt. */
  at: number;
  outcome: string;
  killedPids: readonly number[];
}

/** "Interrupted 17:42 CST by Boss (killed 2)", "Prompted ... by Boss" for an idle agent, '' once it fades or for mail-only outcomes. */
export function interruptTileLine(info: InterruptTileInfo | undefined, now: number): string {
  if (!info || !Number.isFinite(info.at) || now - info.at > INTERRUPT_TILE_MS) return '';
  const verb = info.outcome === 'interrupted' ? 'Interrupted' : info.outcome === 'nothing running' ? 'Prompted' : '';
  if (!verb) return '';
  const killed = info.killedPids.length ? ` (killed ${info.killedPids.length})` : '';
  return `${verb} ${formatLocalClock(info.at)} by ${info.byName || info.by}${killed}`;
}
