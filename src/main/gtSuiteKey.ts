// The WWR gate's verdict for a base and candidate depends only on the files its tests and Unity read. A pair that differs
// from a green pair only under paths nothing reads keeps that green instead of running the gate again.
import { createHash } from 'node:crypto';
import type { HiveManager } from './hive';
import type { CampSuitePlan } from './campMergeSuite';
import { defaultGit } from './harnessFfMerge';
import type { GitCmd } from './gtMergeSuite';

/** Paths in the WWR repo that no Core test, EditMode test or Unity import reads. A trailing slash names a folder, anything
 *  else one file. Add a path only after checking that no test opens it: a path not listed here counts as read. */
export const GT_SUITE_INERT_PATHS_DEFAULT: readonly string[] = ['.agents/', '.claude/', 'AGENTS.md', 'ARCHITECTURE.md', 'CLAUDE.md', 'Tools/FrameCheck/', 'Tools/OpeningTiming/', 'Tools/TowerMock/', 'Tools/VfxBench/'];

/** Folders the gate reads (Unity inputs, the Core projects, and files Core and EditMode tests open by path). */
const GT_SUITE_READ_ROOTS: readonly string[] = ['Assets/', 'Packages/', 'ProjectSettings/', 'docs/', 'Captures/', 'Tools/ConsentTimeZone/', 'Tools/SplatSprites/'];
/** Every top-level name starting with this is a Core project (Core, Core.Tests, Core.Learn and the rest). */
const GT_CORE_PREFIX = 'Core';
/** ScriptExecBitTests reads the mode and first line of every tracked shell script, wherever it lives. */
const ALWAYS_READ = /\.sh$/;
const GLOB_CHARS = /[*?[\]\\]/;
/** Changed paths a kept, carried or dropped row lists. */
export const GT_GREEN_LOG_PATHS = 8;
const SUITE_KEY_PREFIX = 'suite-read:';

const coversPath = (entry: string, path: string): boolean => (entry.endsWith('/') ? path.startsWith(entry) : path === entry);
const ruleFor = (path: string, inert: readonly string[]): string | undefined => (ALWAYS_READ.test(path) ? undefined : inert.find((entry) => coversPath(entry, path)));

function validEntry(entry: unknown): entry is string {
  if (typeof entry !== 'string' || !entry || entry.startsWith('/') || GLOB_CHARS.test(entry) || ALWAYS_READ.test(entry)) return false;
  if (entry.split('/').some((part, i, parts) => part === '.' || part === '..' || (!part && i < parts.length - 1))) return false;
  if (entry.startsWith(GT_CORE_PREFIX)) return false;
  // Refused both ways round: an entry inside a read folder, and a folder entry that holds one.
  return !GT_SUITE_READ_ROOTS.some((root) => entry.startsWith(root) || (entry.endsWith('/') && root.startsWith(entry)));
}

/** The gtSuiteInertPaths setting as the gate uses it: unset or not a list means the default, and an entry the gate
 *  reads (or one that is not a plain repo path) is refused, so its paths count as read. */
export function gtSuiteInertPaths(value: unknown): { paths: string[]; refused: string[] } {
  if (!Array.isArray(value)) return { paths: [...GT_SUITE_INERT_PATHS_DEFAULT], refused: value === undefined || value === null ? [] : ['(not a list)'] };
  const paths = value.filter(validEntry);
  return { paths: [...new Set(paths)], refused: value.filter((entry) => !validEntry(entry)).map(String) };
}

const digest = (lines: readonly string[]): string => createHash('sha256').update(lines.join('\n')).digest('hex');
const entriesOf = (out: string): Array<{ mode: string; type: string; sha: string; name: string }> => out.split('\0').filter(Boolean).map((row) => {
  const tab = row.indexOf('\t');
  const [mode, type, sha] = row.slice(0, tab).split(' ');
  return { mode, type, sha, name: row.slice(tab + 1) };
});

/** A tree as the gate reads it: its entries with unread paths left out, hashed. Null when git cannot list it. */
function readTreeKey(repo: string, treeish: string, prefix: string, inert: readonly string[], git: GitCmd): string | null {
  const listed = git(repo, ['ls-tree', '-z', treeish]);
  if (listed.status !== 0) return null;
  const lines: string[] = [];
  for (const entry of entriesOf(listed.stdout)) {
    const path = prefix + entry.name;
    if (entry.type !== 'tree') {
      if (!ruleFor(path, inert)) lines.push(`${entry.mode} ${entry.sha} ${path}`);
      continue;
    }
    const dir = `${path}/`;
    if (inert.some((rule) => rule.endsWith('/') && dir.startsWith(rule))) {
      const inside = git(repo, ['ls-tree', '-r', '-z', entry.sha]);
      if (inside.status !== 0) return null;
      for (const file of entriesOf(inside.stdout)) if (ALWAYS_READ.test(file.name)) lines.push(`${file.mode} ${file.sha} ${dir}${file.name}`);
    } else if (inert.some((rule) => rule.startsWith(dir))) {
      const sub = readTreeKey(repo, entry.sha, dir, inert, git);
      if (sub === null) return null;
      lines.push(`tree ${sub} ${dir}`);
    } else lines.push(`${entry.mode} ${entry.sha} ${dir}`);
  }
  return digest(lines);
}

/** The saved-green key of a base and candidate by what the gate reads of each, under one inert list. Undefined when
 *  either tree cannot be listed, so nothing is kept. */
export function gtSuitePairKey(repo: string, base: string, candidate: string, inert: readonly string[], git: GitCmd): string | undefined {
  const baseKey = readTreeKey(repo, base, '', inert, git);
  const candidateKey = baseKey === null ? null : readTreeKey(repo, candidate, '', inert, git);
  return baseKey && candidateKey ? `${repo}\0${SUITE_KEY_PREFIX}${digest([...inert].sort())}\0${baseKey}:${candidateKey}` : undefined;
}

interface SuiteReadRow { line: string; at: string; base: string }
const refusedLogged = new WeakMap<HiveManager, string>();

function inertFor(hive: HiveManager): string[] {
  const { paths, refused } = gtSuiteInertPaths(hive.ffMergeDeps?.gtSuiteInertPaths?.());
  const seen = refused.join('\n');
  if (seen !== (refusedLogged.get(hive) ?? '')) {
    refusedLogged.set(hive, seen);
    if (refused.length) hive.appendLog({ kind: 'gt-suite-inert-refused', refused, reason: 'the gate reads these paths, or they are not plain repo paths; they count as read' });
  }
  return paths;
}

/** The paths of a list that the gate reads, under the current gtSuiteInertPaths setting. */
export function gtSuiteReadPaths(hive: HiveManager, paths: readonly string[]): string[] {
  const inert = inertFor(hive);
  return paths.filter((p) => !ruleFor(p, inert));
}

/** The saved-green row a green WWR gate run adds, keyed by what the gate read. */
export function gtSuiteGreenRow(hive: HiveManager, plan: CampSuitePlan, line: string): [string, SuiteReadRow] | undefined {
  const key = gtSuitePairKey(plan.repo, plan.base, plan.candidate, inertFor(hive), hive.ffMergeDeps?.git ?? defaultGit);
  return key ? [key, { line, at: new Date().toISOString(), base: plan.base }] : undefined;
}

/** The green line of an earlier WWR gate run that read the same files as this base and candidate, or undefined. Logs the
 *  paths that moved under the kept green. */
export function keptGtGreen(hive: HiveManager, plan: { branch: string; target: string }, fresh: CampSuitePlan, cardId?: string): string | undefined {
  const git = hive.ffMergeDeps?.git ?? defaultGit;
  const inert = inertFor(hive);
  const rows = hive.loadSavedGreenSuites() as Record<string, Partial<SuiteReadRow>>;
  const key = gtSuitePairKey(fresh.repo, fresh.base, fresh.candidate, inert, git);
  const row = key ? rows[key] : undefined;
  if (!row || typeof row.line !== 'string' || !row.line || typeof row.base !== 'string') return undefined;
  const diff = git(fresh.repo, ['diff', '--name-only', '--no-renames', '-z', row.base, fresh.base]);
  const paths = diff.status === 0 ? diff.stdout.split('\0').filter(Boolean) : [];
  hive.appendLog({ kind: 'gt-green-kept', ...(cardId ? { id: cardId } : {}), branch: plan.branch, target: plan.target, to: fresh.base, from: row.base, pathCount: paths.length, paths: paths.slice(0, GT_GREEN_LOG_PATHS), rules: [...new Set(paths.map((p) => ruleFor(p, inert)).filter(Boolean))] });
  return row.line;
}
