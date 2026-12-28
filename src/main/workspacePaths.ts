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
import { projectEntries, projectEntry, PROJECTS_FILE, type ProjectEntry, type ProjectSuite } from './projects';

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

/** Project names (normalised) that route to a legacy merge kind: a non-legacy projects.json entry named like one is refused. */
const LEGACY_MERGE_NAMES = new Set(['gt', 'hoho', 'camp', 'wwr', 'gravitytactics', 'wheneverwerise', 'hoverboardhostile', 'spheresurvivors', 'pokecamp', 'munderdifflin']);

/** Lowercase letters and digits only: how a card project is matched to a projects.json entry name. */
export const normProjectName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export interface MergeProjects {
  /** Merge kind -> repo: GT/HoHo/Camp for the three legacy entries, else the entry's trimmed name. Null repos are absent. */
  repos: Record<string, string>;
  /** Merge kind -> the base branch projects.json names; a kind with no base has no key. */
  bases: Record<string, string>;
  /** Entries refused as merge targets, each naming the entry and why. */
  problems: string[];
  /** The kinds whose entry names a `suite`: the merge gate runs it. */
  suites: Record<string, ProjectSuite>;
}

/** Every projects.json project with a repo as a merge target (card 1240), so a project cannot be half-registered. A
 *  non-legacy entry is refused (into problems) when its name normalises to a legacy kind or alias, to another entry's
 *  name, or when its repo is another entry's repo: a refused project merges nowhere rather than into another's repo. */
export function mergeProjects(hiveRoot: string | null | undefined): MergeProjects {
  const out: MergeProjects = { repos: {}, bases: {}, problems: [], suites: {} };
  if (!hiveRoot) return out;
  const legacyNames = new Set<string>(Object.values(MERGE_KIND_PROJECT));
  for (const kind of Object.keys(MERGE_KIND_PROJECT) as MergeKind[]) {
    const read = projectEntry(hiveRoot, MERGE_KIND_PROJECT[kind]);
    if (!read.ok || !read.entry.repo) continue;
    if (!addSuite(out, kind, read.entry)) continue;
    out.repos[kind] = read.entry.repo;
    if (read.entry.base) out.bases[kind] = read.entry.base;
  }
  const derived = projectEntries(hiveRoot).filter((e) => !legacyNames.has(e.name) && !!e.repo);
  const byNorm = new Map<string, number>();
  for (const e of derived) byNorm.set(normProjectName(e.name), (byNorm.get(normProjectName(e.name)) ?? 0) + 1);
  const kept = derived.filter((e) => {
    const n = normProjectName(e.name);
    if (LEGACY_MERGE_NAMES.has(n)) { out.problems.push(`${PROJECTS_FILE} entry "${e.name}" is named like a legacy merge kind; rename it (it merges nowhere until then)`); return false; }
    if ((byNorm.get(n) ?? 0) > 1) { out.problems.push(`${PROJECTS_FILE} entry "${e.name}" has the same normalised name as another entry; rename one (neither merges until then)`); return false; }
    return true;
  });
  const pathOf = (p: string): string => resolve(p);
  const legacyPaths = new Set(Object.values(out.repos).map(pathOf));
  const pathCount = new Map<string, number>();
  for (const e of kept) pathCount.set(pathOf(e.repo as string), (pathCount.get(pathOf(e.repo as string)) ?? 0) + 1);
  for (const e of kept) {
    const p = pathOf(e.repo as string);
    if (legacyPaths.has(p) || (pathCount.get(p) ?? 0) > 1) {
      out.problems.push(`${PROJECTS_FILE} entry "${e.name}" shares its repo ${e.repo} with another entry; give each project its own repo (it merges nowhere until then)`);
      continue;
    }
    if (!addSuite(out, e.name, e)) continue;
    out.repos[e.name] = e.repo as string;
    if (e.base) out.bases[e.name] = e.base;
  }
  return out;
}

const OWN_SUITE_KINDS: ReadonlySet<string> = new Set(['Camp', 'GT']);

/** False for a bad `suite`: merging the project untested is worse than not merging it. */
function addSuite(out: MergeProjects, kind: string, entry: ProjectEntry): boolean {
  if (OWN_SUITE_KINDS.has(kind)) {
    if (entry.suite || entry.suiteError) out.problems.push(`${PROJECTS_FILE} entry "${entry.name}": "suite" is ignored, the gate runs its own for this project`);
    return true;
  }
  if (entry.suiteError) {
    out.problems.push(`${PROJECTS_FILE} entry "${entry.name}": ${entry.suiteError} (it merges nowhere until then)`);
    return false;
  }
  if (entry.suite) out.suites[kind] = entry.suite;
  return true;
}

/** The `suite` of the project whose repo this is; undefined for Camp and GT, whose suites are Camp's own. */
export function suiteForRepo(deps: { repos?: Record<string, string | undefined>; suites?: Record<string, ProjectSuite> }, repo: string): ProjectSuite | undefined {
  const kind = Object.keys(deps.suites ?? {}).find((k) => deps.repos?.[k] && resolve(deps.repos[k] as string) === resolve(repo));
  return kind ? deps.suites?.[kind] : undefined;
}

/** The projects.json entry name a merge kind lands in: the legacy entry for GT/HoHo/Camp, else the kind itself. */
export function projectForKind(kind: string): string {
  return (MERGE_KIND_PROJECT as Record<string, string>)[kind] ?? kind;
}

/** The Camp repo the build queue and model catalog read: the PokeCamp entry in projects.json, '' when it is missing. */
export function campRepo(hiveRoot: string | null | undefined): string {
  return mergeRepos(hiveRoot).Camp;
}

/** Why `kind` cannot merge into the `repo` its projects.json entry names (it is not on disk), or null. No repo ('')
 *  is no problem: a null repo is a project without one, so there is nothing to merge into. */
export function mergeRepoProblem(kind: string, repo: string): string | null {
  if (!repo || existsSync(repo)) return null;
  return `the ${projectForKind(kind)} repo ${repo} named in ${PROJECTS_FILE} does not exist on disk`;
}

/** The registered repos that are Obsidian vaults: the ones holding a .obsidian folder. */
export function obsidianVaults(registered: readonly string[], exists: (p: string) => boolean = existsSync): string[] {
  return registered.filter((r) => typeof r === 'string' && !!r && exists(join(r, '.obsidian')));
}

/** The one registered vault, or why there is not exactly one. */
export function soleVault(registered: readonly string[], exists: (p: string) => boolean = existsSync): { ok: true; path: string } | { ok: false; error: string } {
  const vaults = obsidianVaults(registered, exists);
  if (vaults.length === 1) return { ok: true, path: vaults[0] };
  return { ok: false, error: vaults.length ? 'config registeredRepos holds ' + vaults.length + ' Obsidian vaults (' + vaults.join(', ') + '); keep one' : 'no repo in config registeredRepos holds a .obsidian folder' };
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
