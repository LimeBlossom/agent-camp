import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '@/store/store';
import { openCardsFor } from '@shared/agentArchive';

/** Retire a dormant agent: one confirm flow shared by the Command Center
 *  "not started" list and the dormant agent's detail header. */

export interface RetireAgentTarget {
  id: string;
  name: string;
}

export interface RetireAgentDeps {
  t: (key: string, options?: Record<string, unknown>) => string;
  confirm: (message: string) => boolean;
  hiveTasks: () => Promise<unknown>;
  hiveSetArchived: (id: string, archived: boolean) => Promise<unknown>;
  archiveAgent: (id: string) => void;
}

/** Resolves true when the agent was retired, false when the user cancelled. */
export async function retireAgent(target: RetireAgentTarget, deps: RetireAgentDeps): Promise<boolean> {
  let open: string[] = [];
  let tasksLoaded = false;
  try {
    const response = await deps.hiveTasks() as { tasks?: unknown } | null;
    if (!Array.isArray(response?.tasks)) throw new Error('Task list is unavailable');
    open = openCardsFor(target.id, response.tasks);
    tasksLoaded = true;
  } catch { /* report that retirement is unavailable until assigned work can be checked */ }
  if (!tasksLoaded) {
    deps.confirm(deps.t('commandCenter.retireTasksUnavailable', { name: target.name }));
    return false;
  }
  const prompt = open.length
    ? deps.t('commandCenter.retireConfirmOpenCards', { name: target.name, cards: open.join(', ') })
    : deps.t('commandCenter.retireConfirm', { name: target.name });
  if (!deps.confirm(prompt)) return false;
  // Retiring with assigned work strands it on an archived agent. The confirmation
  // names every unfinished card so the user can review and reassign or finish it.
  if (open.length) return false;
  const verdict = await deps.hiveSetArchived(target.id, true) as { ok?: boolean } | null | undefined;
  // The main process refuses a stale roster (the agent was unarchived or respawned since).
  if (verdict && verdict.ok === false) {
    deps.confirm(deps.t('commandCenter.retireStaleRoster', { name: target.name }));
    return false;
  }
  // Updating the store now moves or clears the selection without waiting for the next hive snapshot.
  deps.archiveAgent(target.id);
  return true;
}

export function useRetireAgent(): { retire: (target: RetireAgentTarget) => Promise<boolean> } {
  const { t } = useTranslation();
  const archiveAgent = useStore((s) => s.archiveAgent);
  const retire = useCallback((target: RetireAgentTarget) => retireAgent(target, {
    t: (key, options) => t(key, options) as string,
    confirm: (message) => window.confirm(message),
    hiveTasks: () => window.cth.hiveTasks(),
    hiveSetArchived: (id, archived) => window.cth.hiveSetArchived(id, archived),
    archiveAgent
  }), [t, archiveAgent]);
  return { retire };
}
