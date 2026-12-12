/**
 * Machine-local folders the harness works in. None is spelled out in code: each comes
 * from an environment variable, else from the workspace root, which is config
 * `workspaceRoot` or the real parent folder of the hive home. The app exports the root
 * as MD_WORKSPACE_ROOT at startup so child processes (the Camp MCP servers) resolve the
 * same folders.
 */
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { expandTilde } from './fs';
import { projectEntry, PROJECTS_FILE } from './projects';

type Env = Record<string, string | undefined>;

/** Config `workspaceRoot` when set, else the hive home's real parent (a symlinked home
 *  resolves to where it actually lives), else the user's home folder. */
export function deriveWorkspaceRoot(cfg: { workspaceRoot?: string | null; harnessHome?: string | null }): string {
  if (cfg.workspaceRoot && cfg.workspaceRoot.trim()) return resolve(expandTilde(cfg.workspaceRoot.trim()));
  if (cfg.harnessHome && cfg.harnessHome.trim()) {
    const home = resolve(expandTilde(cfg.harnessHome.trim()));
    let real = home;
    try { real = realpathSync(home); } catch { /* not created yet: use it as given */ }
    return dirname(real);
  }
  return homedir();
}

/** Sets MD_WORKSPACE_ROOT from config unless a launch-environment root was supplied. Call again
 *  after a config write: onboarding sets the hive home without a relaunch. */
export function exportWorkspaceRoot(
  cfg: { workspaceRoot?: string | null; harnessHome?: string | null },
  env: Env = process.env,
  launchRoot?: string
): string {
  const root = launchRoot || deriveWorkspaceRoot(cfg);
  env.MD_WORKSPACE_ROOT = root;
  return root;
}

export function workspaceRoot(env: Env = process.env): string {
  return env.MD_WORKSPACE_ROOT || homedir();
}

/** Where agent build output lives instead of the hive folder: a run's results reach
 *  gigabytes, and inside the hive they filled the root disk (2026-10-11). */
export function hiveScratchRoot(env: Env = process.env): string {
  return env.MD_HIVE_SCRATCH_ROOT || join(workspaceRoot(env), '.hive-scratch');
}

/** The projects.json entry each merge kind lands in: that entry is the one place that names the kind's repo. */
export const MERGE_KIND_PROJECT = { GT: 'WWR', HoHo: 'HoverboardHostile', Camp: 'PokeCamp' } as const;

export type MergeKind = keyof typeof MERGE_KIND_PROJECT;

/** The repos the harness fast-forward merges into, by kind, read from `<hive>/projects.json`. A kind with no hive, no
 *  entry or a null repo is '', never a path built from the environment or the home folder: the packaged app starts
 *  without the launching shell's environment, and such a default pointed WWR merges at a folder that was not there. */
export function mergeRepos(hiveRoot: string | null | undefined): Record<MergeKind, string> {
  const repos: Record<MergeKind, string> = { GT: '', HoHo: '', Camp: '' };
  if (!hiveRoot) return repos;
  for (const kind of Object.keys(MERGE_KIND_PROJECT) as MergeKind[]) {
    const read = projectEntry(hiveRoot, MERGE_KIND_PROJECT[kind]);
    if (read.ok && read.entry.repo) repos[kind] = read.entry.repo;
  }
  return repos;
}

/** The Camp repo the build queue and model catalog read: the PokeCamp entry in projects.json, '' when it is missing. */
export function campRepo(hiveRoot: string | null | undefined): string {
  return mergeRepos(hiveRoot).Camp;
}

/** Why `kind` cannot merge into the `repo` its projects.json entry names (it is not on disk), or null. No repo ('')
 *  is no problem: a null repo is a project without one, so there is nothing to merge into. */
export function mergeRepoProblem(kind: MergeKind, repo: string): string | null {
  if (!repo || existsSync(repo)) return null;
  return `the ${MERGE_KIND_PROJECT[kind]} repo ${repo} named in ${PROJECTS_FILE} does not exist on disk`;
}

/** Top-level folders where agents must not leave files (they belong in
 *  <workspace>/.hive-scratch/<agent-id>/). */
export function strayWatchDirs(env: Env = process.env): string[] {
  const root = workspaceRoot(env);
  return [root, join(root, 'GameDev'), join(root, 'GameDev', '_Game Jams')];
}

/** The merge target that is `cwd` or holds it, else null. Unset ('') targets are skipped. */
export function mergeTargetHolding(cwd: string, repos: string[]): string | null {
  const at = resolve(cwd);
  for (const repo of repos) {
    if (!repo) continue;
    const root = resolve(repo);
    if (at === root || at.startsWith(root + sep)) return repo;
  }
  return null;
}

/** Why a worker may not start in `cwd`, or null. A shell started inside a merge target
 *  lets an unjailed worker write Lime's main tree; the Boss is exempt. */
export function workerCwdRefusal(meta: { id: string; isGod?: boolean | null }, cwd: string, repos: string[]): string | null {
  if (meta.isGod) return null;
  const repo = mergeTargetHolding(cwd, repos);
  return repo ? `worker ${meta.id} may not start in ${cwd}: it is inside the merge target ${repo}; use its scratch folder or a worktree` : null;
}

export interface WorkerCwdPolicy { repos: string[]; scratchRoot: string; bossId?: string | null }

/** `entry` with its cwd moved to <scratchRoot>/<id> when it is a worker recorded inside a
 *  merge target; otherwise `entry` itself. */
export function migrateWorkerCwd<T>(entry: T, policy: WorkerCwdPolicy): T {
  const a = entry as { id?: unknown; cwd?: unknown; isGod?: unknown } | null;
  if (!a || typeof a !== 'object' || typeof a.id !== 'string' || typeof a.cwd !== 'string') return entry;
  if (a.isGod === true || (policy.bossId && a.id === policy.bossId)) return entry;
  if (!mergeTargetHolding(a.cwd, policy.repos)) return entry;
  return { ...(entry as Record<string, unknown>), cwd: join(policy.scratchRoot, a.id) } as T;
}

/** registry.json with every worker recorded in a merge target moved to its scratch folder. */
export function migrateRegistryWorkerCwds<A extends { cwd?: string }, R extends { godId?: string | null; agents?: Record<string, A> }>(
  reg: R, policy: Omit<WorkerCwdPolicy, 'bossId'>
): { registry: R; moved: string[] } {
  const moved: string[] = [];
  const agents: Record<string, A> = {};
  for (const [id, a] of Object.entries(reg.agents ?? {})) {
    const next = migrateWorkerCwd({ ...a, id }, { ...policy, bossId: reg.godId });
    if (next.cwd !== a.cwd) { moved.push(id); agents[id] = { ...a, cwd: next.cwd }; } else agents[id] = a;
  }
  return { registry: moved.length ? { ...reg, agents } : reg, moved };
}
