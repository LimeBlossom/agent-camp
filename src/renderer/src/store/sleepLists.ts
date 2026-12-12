/**
 * Moves an agent from the live floor onto the restorable (dormant) list. Structural
 * like `archiveLists.ts`, testable without zustand. A dormant agent has no queue to
 * deliver into, so its queue hold goes with it: the dormant poll wakes it for that
 * work instead of the hold waiting on a terminal that no longer exists.
 */
interface SleepableAgent {
  id: string;
  ptyId?: string;
  rewaking?: boolean;
  status?: string;
  action?: string;
  carrying?: unknown;
  currentStation?: unknown;
  seedPrompt?: unknown;
}

interface SleepLists<T, H> { agents: T[]; restorableAgents: T[]; queueHolds: Record<string, H> }

export interface SleepOptions {
  /** Only sleep the floor entry running this session; a newer session stays up. */
  ptyId?: string;
  rewaking?: boolean;
}

/** The lists after putting `id` to sleep, or null when there is nothing to change. */
export function sleepFromLists<T extends SleepableAgent, H>(
  state: SleepLists<T, H>,
  id: string,
  opts: SleepOptions = {}
): SleepLists<T, H> | null {
  const target = state.agents.find((a) => a.id === id);
  if (!target) {
    const asleep = state.restorableAgents.find((a) => a.id === id);
    if (!asleep || opts.rewaking === undefined || !!asleep.rewaking === opts.rewaking) return null;
    const restorableAgents = state.restorableAgents.map((a) => (a.id === id ? { ...a, rewaking: opts.rewaking ? true : undefined } : a));
    return { agents: state.agents, restorableAgents, queueHolds: state.queueHolds };
  }
  if (opts.ptyId !== undefined && target.ptyId !== opts.ptyId) return null;
  const sleeping = {
    ...target,
    rewaking: opts.rewaking ? true : undefined,
    status: 'idle',
    action: 'dormant',
    carrying: undefined,
    currentStation: undefined,
    seedPrompt: undefined
  } as T;
  const agents = state.agents.filter((a) => a.id !== id);
  const restorableAgents = [...state.restorableAgents.filter((a) => a.id !== id), sleeping];
  const { [id]: _holdGone, ...queueHolds } = state.queueHolds;
  return { agents, restorableAgents, queueHolds };
}
