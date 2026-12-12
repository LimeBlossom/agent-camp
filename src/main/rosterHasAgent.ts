/** Whether the roster snapshot has a live or restorable row for this agent id. */
export function rosterHasAgent(snap: { agents?: unknown; restorable?: unknown } | null | undefined, id: string): boolean {
  const has = (list: unknown): boolean => Array.isArray(list) && list.some((row) =>
    !!row && typeof row === 'object' && (row as { id?: unknown }).id === id);
  return !!id && (has(snap?.agents) || has(snap?.restorable));
}
