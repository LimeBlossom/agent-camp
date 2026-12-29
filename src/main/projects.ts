import * as fs from 'node:fs';
import * as path from 'node:path';

export const PROJECTS_FILE = 'projects.json';

/** One `<hive>/projects.json` entry. `repo` null is a project with no repo: its worker gets a plain scratch folder. */
export interface ProjectEntry {
  name: string;
  repo: string | null;
  /** The branch a card's clone starts from. */
  base?: string;
  /** Gitignored folders (repo-relative) the main checkout holds and a worker worktree must get a copy of. */
  vendorDirs?: string[];
  /** The tests and type check the merge gate runs itself. */
  suite?: ProjectSuite;
  /** Set instead of `suite` when the entry's value is bad: the project then merges nowhere. */
  suiteError?: string;
}

/** Paths only, never commands: the jailed Boss can write projects.json, and the gate runs unjailed. */
export interface ProjectSuite {
  /** Repo-relative `node --test` files or globs. */
  tests: string[];
  /** Repo-relative tsconfig: the gate runs the repo's own `tsc --noEmit -p` on it. */
  typecheck?: string;
  /** `--test-concurrency`; unset uses the Camp suite's. */
  concurrency?: number;
  /** `--test-timeout`, which node applies to each whole test file too; unset uses the Camp suite's (120 s). */
  timeoutSec?: number;
}

const SUITE_KEYS = ['tests', 'typecheck', 'concurrency', 'timeoutSec'];
/** The largest value of each number setting; timeoutSec stays under the gate's cap on a whole run. */
const SUITE_NUMBER_MAX = { concurrency: 64, timeoutSec: 900 } as const;
/** A name a project reads as "already jailed"; the suffix keeps projects.json from setting LD_PRELOAD and the like. */
const JAILED_ENV = /^[A-Z][A-Z0-9_]*_JAILED$/;

const repoPath = (v: unknown): v is string => typeof v === 'string' && !!v && !v.startsWith('-') && !path.isAbsolute(v) && !v.split(/[\\/]/).includes('..');

function parseSuite(v: unknown): { suite: ProjectSuite } | { suiteError: string } {
  const bad = (why: string) => ({ suiteError: `"suite" ${why}` });
  if (!v || typeof v !== 'object' || Array.isArray(v)) return bad('must be an object');
  const s = v as Record<string, unknown>;
  const unknown = Object.keys(s).filter((k) => !SUITE_KEYS.includes(k));
  if (unknown.length) return bad(`has unknown key(s) ${unknown.join(', ')}; it takes ${SUITE_KEYS.join(', ')}`);
  if (!Array.isArray(s.tests) || !s.tests.length || !s.tests.every(repoPath)) return bad('"tests" must be a non-empty list of repo-relative paths or globs');
  if (s.typecheck !== undefined && !repoPath(s.typecheck)) return bad('"typecheck" must be a repo-relative tsconfig path');
  const numbers: Partial<Record<keyof typeof SUITE_NUMBER_MAX, number>> = {};
  for (const [key, max] of Object.entries(SUITE_NUMBER_MAX) as Array<[keyof typeof SUITE_NUMBER_MAX, number]>) {
    const n = s[key];
    if (n === undefined) continue;
    if (!(Number.isInteger(n) && (n as number) >= 1 && (n as number) <= max)) return bad(`"${key}" must be a whole number from 1 to ${max}`);
    numbers[key] = n as number;
  }
  return { suite: { tests: s.tests as string[], ...(s.typecheck !== undefined ? { typecheck: s.typecheck as string } : {}), ...numbers } };
}

/** The relative, in-repo strings of a vendorDirs value; anything else is dropped. */
export function cleanVendorDirs(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((d): d is string => typeof d === 'string' && !!d.trim() && !path.isAbsolute(d) && !d.split(/[\\/]/).includes('..'));
}

export type ProjectEntryResult = { ok: true; entry: ProjectEntry } | { ok: false; error: string };

function readProjects(hiveRoot: string): { ok: true; list: unknown[] } | { ok: false; error: string } {
  const file = path.join(hiveRoot, PROJECTS_FILE);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { ok: false, error: `${file} is missing or not JSON (${(e as Error).message}); every card project needs a {name, repo} entry there.` };
  }
  if (!Array.isArray(parsed)) return { ok: false, error: `${file} must be an array of {name, repo} entries.` };
  return { ok: true, list: parsed };
}

/** The `{name, repo, base}` entry for a card's project. A bare name, an entry without a `repo` key
 *  and a missing or malformed file are all errors: the bundled name list has no repos to fall back on. */
export function projectEntry(hiveRoot: string, name: string): ProjectEntryResult {
  const want = name.trim();
  const read = readProjects(hiveRoot);
  if (!read.ok) return { ok: false, error: `No entry for project "${want}": ${read.error}` };
  for (const p of read.list) {
    if (typeof p === 'string') {
      if (p.trim() === want) return { ok: false, error: `Project "${want}" is a bare name in ${PROJECTS_FILE}; it needs a {"name", "repo"} entry (repo null for no repo).` };
      continue;
    }
    if (!p || typeof p !== 'object') continue;
    const e = p as Record<string, unknown>;
    if (typeof e.name !== 'string' || e.name.trim() !== want) continue;
    if (!('repo' in e)) return { ok: false, error: `Project "${want}" in ${PROJECTS_FILE} has no "repo" key; write the repo path, or null for no repo.` };
    if (e.repo !== null && (typeof e.repo !== 'string' || !path.isAbsolute(e.repo))) {
      return { ok: false, error: `Project "${want}" in ${PROJECTS_FILE}: "repo" must be an absolute path or null.` };
    }
    const entry: ProjectEntry = { name: want, repo: e.repo as string | null };
    if (typeof e.base === 'string' && e.base.trim()) entry.base = e.base.trim();
    const vendorDirs = cleanVendorDirs(e.vendorDirs);
    if (vendorDirs.length) entry.vendorDirs = vendorDirs;
    if ('suite' in e) Object.assign(entry, parseSuite(e.suite));
    return { ok: true, entry };
  }
  return { ok: false, error: `Project "${want}" has no entry in ${PROJECTS_FILE}; add {"name": "${want}", "repo": <path or null>}.` };
}

/** Every well-formed {name, repo} entry in projects.json (name trimmed, repo an absolute path or null, base trimmed when
 *  set), in file order; [] when the file is missing or malformed. Bare names and malformed entries are left out. */
export function projectEntries(hiveRoot: string): ProjectEntry[] {
  const read = readProjects(hiveRoot);
  if (!read.ok) return [];
  const out: ProjectEntry[] = [];
  for (const p of read.list) {
    if (!p || typeof p !== 'object') continue;
    const e = p as Record<string, unknown>;
    if (typeof e.name !== 'string' || !e.name.trim() || !('repo' in e)) continue;
    if (e.repo !== null && (typeof e.repo !== 'string' || !path.isAbsolute(e.repo))) continue;
    const entry: ProjectEntry = { name: e.name.trim(), repo: e.repo as string | null };
    if (typeof e.base === 'string' && e.base.trim()) entry.base = e.base.trim();
    if ('suite' in e) Object.assign(entry, parseSuite(e.suite));
    out.push(entry);
  }
  return out;
}

/** The names a project's rule hold ignores, and what is wrong with the setting when it cannot be used. */
export interface RuleSkips { names: readonly string[]; problem?: string }

/** Per project name, the ruleSkipNames an entry with none gets: names its rules use too loosely to hold a merge on. */
const DEFAULT_RULE_SKIP_NAMES: Record<string, readonly string[]> = { WWR: ['DisplayName', 'UnitType'] };
const IDENTIFIER = /^[A-Za-z_]\w*$/;

/** Each project's `ruleSkipNames` from `<hive>/projects.json`, by absolute repo path, read live so an edit needs no
 *  restart. [] skips nothing; a value that is not a list of identifiers is refused whole and the default is used. */
export function ruleSkipsByRepo(hiveRoot: string | null | undefined): Record<string, RuleSkips> {
  const read = hiveRoot ? readProjects(hiveRoot) : null;
  const out: Record<string, RuleSkips> = {};
  if (!read?.ok) return out;
  for (const p of read.list) {
    if (!p || typeof p !== 'object') continue;
    const { name, repo, ruleSkipNames: v } = p as Record<string, unknown>;
    if (typeof name !== 'string' || typeof repo !== 'string' || !path.isAbsolute(repo)) continue;
    const names = DEFAULT_RULE_SKIP_NAMES[name.trim()] ?? [];
    const good = Array.isArray(v) && v.every((n) => typeof n === 'string' && IDENTIFIER.test(n));
    out[path.resolve(repo)] = good ? { names: v as string[] }
      : v === undefined ? { names }
      : { names, problem: `ruleSkipNames of ${name.trim()} in ${PROJECTS_FILE} is not a list of code names, so its default is used` };
  }
  return out;
}

/** Names from projects.json, bare strings and entries alike, or undefined when the file is missing, malformed or empty. */
export function projectNames(hiveRoot: string): string[] | undefined {
  const read = readProjects(hiveRoot);
  if (!read.ok || read.list.length === 0) return undefined;
  const names: string[] = [];
  for (const p of read.list) {
    const n = typeof p === 'string' ? p : (p && typeof p === 'object' ? (p as Record<string, unknown>).name : undefined);
    if (typeof n !== 'string' || !n.trim()) return undefined;
    names.push(n.trim());
  }
  return names;
}

/** Absolute `repo` paths from `<hive>/projects.json`, or `[]` when missing or malformed. */
export function projectRepos(hiveRoot: string): string[] {
  const read = readProjects(hiveRoot);
  if (!read.ok) return [];
  const repos: string[] = [];
  for (const p of read.list) {
    if (!p || typeof p !== 'object') continue;
    const repo = (p as Record<string, unknown>).repo;
    if (typeof repo === 'string' && path.isAbsolute(repo)) repos.push(repo);
  }
  return repos;
}

/** Every entry's `jailedEnv`: the variables an agent jail sets to 1, so a project's tests skip what needs a sandbox of
 *  their own (bwrap cannot nest). A name that is not *_JAILED is dropped. */
export function projectJailedEnv(hiveRoot: string): string[] {
  const read = readProjects(hiveRoot);
  if (!read.ok) return [];
  const names = read.list.map((p) => (p && typeof p === 'object' ? (p as Record<string, unknown>).jailedEnv : undefined));
  return [...new Set(names.filter((n): n is string => typeof n === 'string' && JAILED_ENV.test(n)))];
}

/** Every project's absolute `repo` with its `base` branch from `<hive>/projects.json` (card 3986: the worker jail pins
 *  these read-only), or `[]` when missing or malformed. Entries with no repo or no base are left out. */
export function projectBases(hiveRoot: string): Array<{ repo: string; base: string }> {
  const read = readProjects(hiveRoot);
  if (!read.ok) return [];
  const out: Array<{ repo: string; base: string }> = [];
  for (const p of read.list) {
    if (!p || typeof p !== 'object') continue;
    const { repo, base } = p as Record<string, unknown>;
    if (typeof repo === 'string' && path.isAbsolute(repo) && typeof base === 'string' && base.trim()) out.push({ repo, base: base.trim() });
  }
  return out;
}
