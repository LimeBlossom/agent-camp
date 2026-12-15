import { cardColumnsOf } from './waitingOn';

/** Most sticky notes a desk shows; past it the rest collapse into one pile, like a cork board's. */
export const DESK_NOTE_CAP = 6;
/** Horizontal step between desk notes, px. */
export const DESK_NOTE_STEP = 7;

/** Status the floor draws for a card. A raw-doing card the Tasks tab does not count as Doing moves to the board its column names: blocked (waits on a worker or card) to the blocked cork, review (waits on the Boss) to the todo cork. Never dropped. */
export function floorStatus(card: { status?: unknown }, allTasks: readonly unknown[]): string {
  return floorStatusOf(allTasks)(card);
}

/** floorStatus for every card of one board poll: the board is read once, not once per card. */
export function floorStatusOf(allTasks: readonly unknown[]): (card: { status?: unknown }) => string {
  const column = cardColumnsOf(allTasks);
  return (card) => {
    const raw = String(card.status ?? 'todo');
    if (raw !== 'doing') return raw;
    const col = column(card);
    return col === 'blocked' ? 'blocked' : col === 'review' || col === 'merging' ? 'todo' : raw;
  };
}

/** One desk: note offsets (capped) and whether the overflow pile shows. */
export function deskNoteSlots(count: number): { notes: Array<{ x: number; y: number }>; pile: boolean } {
  const shown = Math.min(Math.max(0, count), DESK_NOTE_CAP);
  const notes = Array.from({ length: shown }, (_, i) => ({ x: i * DESK_NOTE_STEP, y: -(i % 2) }));
  return { notes, pile: count > DESK_NOTE_CAP };
}
