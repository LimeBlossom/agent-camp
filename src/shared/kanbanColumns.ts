import { withoutBacklog } from './backlog';
import { cardColumnsOf } from './waitingOn';

export const KANBAN_STATUSES = ['todo', 'doing', 'review', 'merging', 'blocked', 'done'] as const;
export type KanbanStatus = (typeof KANBAN_STATUSES)[number];

/** The Tasks kanban's columns and header count. Shelved cards are in the Backlog tab only.
 *  The Blocked column is derived from `computeWaitingOn` (never a stored status). */
export function kanbanColumns<T extends { status?: unknown; backloggedAt?: unknown }>(
  tasks: readonly T[]
): { total: number; columns: { key: KanbanStatus; cards: T[] }[] } {
  const board = withoutBacklog(tasks);
  const columnOf = cardColumnsOf(tasks);
  const columns = new Map(board.map((t) => [t, columnOf(t)]));
  return {
    total: board.length,
    columns: KANBAN_STATUSES.map((key) => ({ key, cards: board.filter((t) => columns.get(t) === key) })),
  };
}
