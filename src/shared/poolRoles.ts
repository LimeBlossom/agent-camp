/**
 * Which agent roles join the worker pool at spawn, and with what entry: config.json `poolAssignment.roles` over the
 * defaults below. Main enrolls from it and the Add Agent form reads it to say when a role has no entry.
 */

import { preferredAgentRole, REVIEWER_ROLE } from './agentRole';
import { CARD_NEEDS, isCardNeeds, type CardNeed } from './cardNeeds';
import { isPoolKind, POOL_KINDS, type PoolKind } from './poolCard';
import { isWorkerProjects, type WorkerProjects } from './poolProjects';

export interface PoolRoleEntry { kinds: PoolKind[]; projects: WorkerProjects; needs?: CardNeed[] }

/** Copy the entry of a listed worker with the same role, else of the first configured worker. */
export const PEER_ENTRY = 'peer';

/** An entry to enroll with, "peer", or null to keep a default role out of the pool. */
export type PoolRoleSetting = PoolRoleEntry | typeof PEER_ENTRY | null;

export const DEFAULT_POOL_ROLES: Readonly<Record<string, PoolRoleSetting>> = {
  'Software Developer': PEER_ENTRY,
  'Research Assistant': PEER_ENTRY
};

const roleKey = (role: string | undefined): string => (role ?? '').trim().toLowerCase();

/** Checked role settings, looked up without regard to case or outer spaces. */
export class PoolRoles {
  private readonly byRole = new Map<string, Exclude<PoolRoleSetting, null>>();

  set(role: string, setting: PoolRoleSetting): void {
    if (setting === null) this.byRole.delete(roleKey(role));
    else this.byRole.set(roleKey(role), setting);
  }

  get(role: string | undefined): Exclude<PoolRoleSetting, null> | undefined {
    return this.byRole.get(roleKey(role));
  }
}

/** The setting as checked, or a string saying what is wrong with it. */
function checkSetting(raw: unknown): { setting: PoolRoleSetting } | string {
  if (raw === null || raw === PEER_ENTRY) return { setting: raw };
  if (typeof raw !== 'object' || Array.isArray(raw)) return `must be an entry object, "${PEER_ENTRY}" or null`;
  const { kinds, projects, needs } = raw as { kinds?: unknown; projects?: unknown; needs?: unknown };
  if (!Array.isArray(kinds) || !kinds.length || !kinds.every(isPoolKind)) return `kinds must list one or more of ${POOL_KINDS.join(', ')}`;
  if (!isWorkerProjects(projects) || (Array.isArray(projects) && !projects.length)) return 'projects must list one or more project names, or be {"except": [names]}';
  if (needs !== undefined && !isCardNeeds(needs)) return `needs may list only ${CARD_NEEDS.join(', ')}`;
  return { setting: { kinds: [...kinds], projects: 'except' in projects ? { except: projects.except.map((p) => p.trim()) } : projects.map((p) => p.trim()), ...(needs ? { needs: [...needs] } : {}) } };
}

/** `poolAssignment.roles` over the defaults, role by role. A bad value is named in `bad` and ignored, so that role keeps its default, if it has one. */
export function parsePoolRoles(raw: unknown): { roles: PoolRoles; bad: string[] } {
  const roles = new PoolRoles();
  for (const [role, setting] of Object.entries(DEFAULT_POOL_ROLES)) roles.set(role, setting);
  if (raw === undefined || raw === null) return { roles, bad: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { roles, bad: ['poolAssignment.roles must be an object of role names'] };
  const bad: string[] = [];
  for (const [role, value] of Object.entries(raw)) {
    const checked = role.trim() ? checkSetting(value) : 'the role name is blank';
    if (typeof checked === 'string') bad.push(`poolAssignment.roles "${role}": ${checked}`);
    else roles.set(role, checked.setting);
  }
  return { roles, bad };
}

/** What the Add Agent form says about the pool: `role` is set when an agent with it would not join, `bad` names ignored settings.
 *  A direct-assign-only agent stays out on purpose, so it gets neither. */
export function poolRoleNotice(role: string | undefined, directAssignOnly: boolean, raw: unknown): { role?: string; bad: string[] } {
  if (directAssignOnly) return { bad: [] };
  const { roles, bad } = parsePoolRoles(raw);
  const registered = preferredAgentRole(role, undefined);
  // Reviewers stay out of the pool on purpose (notInPool), so a missing entry for them is not a gap.
  const reviewer = roleKey(registered) === roleKey(REVIEWER_ROLE);
  return roles.get(registered) || reviewer ? { bad } : { role: registered, bad };
}
