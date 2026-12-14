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
    out.push(entry);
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
