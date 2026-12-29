import type { HarnessConfig } from './config';
import { PEER_ENTRY, parsePoolRoles, poolRoleNotice, type PoolRoles } from '../shared/poolRoles';
import { copyProjects } from '../shared/poolProjects';
import { REVIEWER_ROLE } from '../shared/agentRole';

export type PoolWorkers = NonNullable<NonNullable<HarnessConfig['poolAssignment']>['workers']>;
export type PoolWorkerEntry = PoolWorkers[string];

/** The meta fragment for a Spawn request's direct-assign-only flag: only a literal true sets it, so a stray value never opts a worker out of the pool. */
export function directAssignMeta(raw: unknown): { directAssignOnly?: true } {
  return raw === true ? { directAssignOnly: true } : {};
}

interface AgentRow { role?: string; archived?: boolean; isGod?: boolean; isAssistant?: boolean; directAssignOnly?: boolean }

/** Entry for a newly spawned agent, from its role's setting: the role's own entry, or for "peer" a copy of a worker with the same role,
 *  else of any configured worker. Null when the role has no setting, there is nothing to copy, or the agent is already listed. */
export function enrollmentFor(id: string, role: string | undefined, workers: PoolWorkers, agents: Record<string, AgentRow>, roles: PoolRoles): PoolWorkerEntry | null {
  const setting = roles.get(role);
  if (!setting || workers[id]) return null;
  const ids = Object.keys(workers);
  const sameRole = ids.find((w) => (agents[w]?.role ?? '').trim().toLowerCase() === (role ?? '').trim().toLowerCase());
  const template = setting === PEER_ENTRY ? workers[sameRole ?? ids[0] ?? ''] : setting;
  if (!template) return null;
  return { kinds: [...template.kinds], projects: copyProjects(template.projects), ...(template.needs ? { needs: [...template.needs] } : {}) };
}

export interface EnrollPlan { workers?: PoolWorkers; notice?: string; bad: string[] }

/** What a newly created agent does to the pool: the workers map to persist (absent when it does not enroll), a notice for the Boss
 *  when its role has no pool entry, and the config values ignored. `quiet` skips the notice for an ephemeral spawned worker: those
 *  come from a Boss spawn request, and the Boss already hears of each spawn. */
export function poolEnrollPlan(id: string, role: string, poolAssignment: HarnessConfig['poolAssignment'] | undefined, agents: Record<string, AgentRow>, quiet = false): EnrollPlan {
  const workers = poolAssignment?.workers ?? {};
  const { roles, bad } = parsePoolRoles(poolAssignment?.roles);
  const entry = enrollmentFor(id, role, workers, agents, roles);
  if (entry) return { workers: { ...workers, [id]: entry }, bad };
  const missing = quiet ? undefined : poolRoleNotice(role, false, poolAssignment?.roles).role;
  return {
    bad,
    ...(missing ? { notice: `${id} was created with role "${missing}", which has no pool entry, so it gets no pool cards. Add a poolAssignment.roles entry in config.json to enroll that role, or mark the agent direct-assign-only.` } : {})
  };
}

/** Rewrites the old per-worker project lists once. A worker whose role has its own entry in poolAssignment.roles is a
 *  specialist and keeps its list; every other one becomes general, excluding the registered projects its list lacked, so
 *  nothing it did not take starts being served. Null when there is nothing to do. */
export function migratePoolProjects(
  poolAssignment: HarnessConfig['poolAssignment'] | undefined,
  agents: Record<string, AgentRow>,
  registered: readonly string[]
): { poolAssignment: NonNullable<HarnessConfig['poolAssignment']>; excluded: Record<string, string[]> } | null {
  if (!poolAssignment?.workers || poolAssignment.projectsMigrated) return null;
  const { roles } = parsePoolRoles(poolAssignment.roles);
  const excluded: Record<string, string[]> = {};
  const workers = Object.fromEntries(Object.entries(poolAssignment.workers).map(([id, entry]) => {
    const list = entry?.projects;
    const setting = roles.get(agents[id]?.role);
    if (!agents[id] || !Array.isArray(list) || (setting && setting !== PEER_ENTRY)) return [id, entry];
    excluded[id] = registered.filter((p) => !list.includes(p));
    return [id, { ...entry, projects: { except: excluded[id] } }];
  }));
  return { poolAssignment: { ...poolAssignment, workers, projectsMigrated: true }, excluded };
}

/** Registry agents that are live candidates for pool work yet absent from poolAssignment.workers. */
export function notInPool(agents: Record<string, AgentRow>, workers: PoolWorkers, godId?: string | null): string[] {
  return Object.entries(agents)
    .filter(([id, a]) => !a.archived && !a.isGod && !a.isAssistant && !a.directAssignOnly && id !== godId && !workers[id]
      && (a.role ?? '').trim().toLowerCase() !== REVIEWER_ROLE.trim().toLowerCase())
    .map(([id]) => id);
}
