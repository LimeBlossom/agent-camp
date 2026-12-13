/**
 * Moves an agent into `archivedAgents` from whichever list holds it: the live roster
 * or the dormant one. A dormant agent left on `restorableAgents` stays wakeable by
 * mail, so it must leave that list too. Structural like `agentPatch.ts`, testable
 * without zustand. A list that is left alone comes back as the same array.
 */
interface ArchivableAgent {
  id: string;
  archived?: boolean;
  ptyId?: string;
  status?: string;
  action?: string;
  carrying?: unknown;
  currentStation?: unknown;
}

interface ArchiveLists<T> { agents: T[]; restorableAgents: T[]; archivedAgents: T[] }

/** The three lists after archiving `id`, or null when neither live nor dormant list holds it. */
export function archiveFromLists<T extends ArchivableAgent>(state: ArchiveLists<T>, id: string): ArchiveLists<T> | null {
  const target = state.agents.find((a) => a.id === id) ?? state.restorableAgents.find((a) => a.id === id);
  if (!target) return null;
  const agents = state.agents.some((a) => a.id === id) ? state.agents.filter((a) => a.id !== id) : state.agents;
  const restorableAgents = state.restorableAgents.some((a) => a.id === id)
    ? state.restorableAgents.filter((a) => a.id !== id)
    : state.restorableAgents;
  const archivedEntry = {
    ...target,
    archived: true,
    ptyId: undefined,
    status: 'idle',
    action: 'archived',
    carrying: undefined,
    currentStation: undefined
  } as T;
  const archivedAgents = [...state.archivedAgents.filter((a) => a.id !== id), archivedEntry];
  return { agents, restorableAgents, archivedAgents };
}

/**
 * Card 4801: dismissing a restorable row. An agent that was respawned onto `agents` just
 * leaves `restorable`; any other lands in `archived`, so it never drops off every list.
 * Null when `restorable` does not hold it.
 */
export function dismissFromLists<T extends ArchivableAgent>(state: ArchiveLists<T>, id: string): ArchiveLists<T> | null {
  if (!state.restorableAgents.some((a) => a.id === id)) return null;
  if (!state.agents.some((a) => a.id === id)) return archiveFromLists(state, id);
  return { ...state, restorableAgents: state.restorableAgents.filter((a) => a.id !== id) };
}

/**
 * Card 4801: reopening onto `restorable`. The archived entry wins (it keeps its look);
 * otherwise `rebuilt` (the row main put on the roster) is adopted when no list holds the id.
 * Null when there is nothing to do, so a row is never doubled.
 */
export function reopenFromLists<T extends ArchivableAgent>(state: ArchiveLists<T>, id: string, rebuilt?: T): ArchiveLists<T> | null {
  const target = state.archivedAgents.find((a) => a.id === id);
  if (target) {
    const reopened = { ...target, archived: false, action: 'reopening' } as T;
    return {
      agents: state.agents,
      archivedAgents: state.archivedAgents.filter((a) => a.id !== id),
      restorableAgents: [...state.restorableAgents.filter((a) => a.id !== id), reopened]
    };
  }
  if (!rebuilt || rebuilt.id !== id) return null;
  if (state.agents.some((a) => a.id === id) || state.restorableAgents.some((a) => a.id === id)) return null;
  return { ...state, restorableAgents: [...state.restorableAgents, { ...rebuilt, archived: false } as T] };
}
