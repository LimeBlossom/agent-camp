import type { HarnessConfig } from './config';
import { REVIEWER_ROLE } from '../shared/reviewReport';

export type PoolWorkers = NonNullable<NonNullable<HarnessConfig['poolAssignment']>['workers']>;
export type PoolWorkerEntry = PoolWorkers[string];

/** Registry roles whose agents take pool cards; a spawn with one of these joins poolAssignment.workers. */
export const POOL_ROLES: readonly string[] = ['Software Developer', 'Research Assistant'];

export function isPoolRole(role: string | undefined): boolean {
  const r = (role ?? '').trim().toLowerCase();
  return POOL_ROLES.some((p) => p.toLowerCase() === r);
}

/** The meta fragment for a Spawn request's direct-assign-only flag: only a literal true sets it, so a stray value never opts a worker out of the pool. */
export function directAssignMeta(raw: unknown): { directAssignOnly?: true } {
  return raw === true ? { directAssignOnly: true } : {};
}

interface AgentRow { role?: string; archived?: boolean; isGod?: boolean; isAssistant?: boolean; directAssignOnly?: boolean }

/** Entry for a newly spawned pool-role agent: a copy of a peer with the same role, else of any configured worker. Null when nothing is configured to copy or the agent is already listed. */
export function enrollmentFor(id: string, role: string | undefined, workers: PoolWorkers, agents: Record<string, AgentRow>): PoolWorkerEntry | null {
  if (!isPoolRole(role) || workers[id]) return null;
  const ids = Object.keys(workers);
  const sameRole = ids.find((w) => (agents[w]?.role ?? '').trim().toLowerCase() === (role ?? '').trim().toLowerCase());
  const template = workers[sameRole ?? ids[0] ?? ''];
  if (!template) return null;
  return { kinds: [...template.kinds], projects: [...template.projects], ...(template.needs ? { needs: [...template.needs] } : {}) };
}

/** Registry agents that are live candidates for pool work yet absent from poolAssignment.workers. */
export function notInPool(agents: Record<string, AgentRow>, workers: PoolWorkers, godId?: string | null): string[] {
  return Object.entries(agents)
    .filter(([id, a]) => !a.archived && !a.isGod && !a.isAssistant && !a.directAssignOnly && id !== godId && !workers[id]
      && (a.role ?? '').trim().toLowerCase() !== REVIEWER_ROLE.trim().toLowerCase())
    .map(([id]) => id);
}
