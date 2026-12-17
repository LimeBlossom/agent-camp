import { PICHU_ID } from './bossLane';

export interface SeatPickState {
  /** Total seats on the floor. */
  count: number;
  claimed: ReadonlySet<number>;
  /** Index of Pichu's own seat, or -1 when the theme has none. */
  pichuSeat: number;
}

/** Seat 0 (desk-ceo) is the god agent's. Pichu gets its own desk when the theme has one; nobody else is handed it. */
export function pickSeat(agent: { id: string; isGod?: boolean }, s: SeatPickState): number | null {
  if (agent.isGod) return 0;
  if (agent.id === PICHU_ID && s.pichuSeat > 0 && !s.claimed.has(s.pichuSeat)) return s.pichuSeat;
  for (let i = 1; i < s.count; i++) {
    if (i === s.pichuSeat && agent.id !== PICHU_ID) continue;
    if (!s.claimed.has(i)) return i;
  }
  return null;
}
