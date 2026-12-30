/**
 * Safety audit shared by every post-merge worktree closeout (approved, ordinary and
 * auto-merge, via cleanupMergedWorktree) and by the standup's leftover triage.
 * Each check fails closed: anything it cannot read keeps the tree.
 */

import { formerAgentIds } from './agentRenames';
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import { differingNow, type MainCopyMemory } from './mainCopies';

/** Ignored folders a tree may hold and still be removed: tools rebuild them. */
export const REGENERABLE_DIRS = new Set(['Library', 'Temp', 'obj', 'bin', 'node_modules', '__pycache__']);
export const OPEN_STATUSES = new Set(['todo', 'doing', 'blocked']);
/** Names quoted in a refusal before the rest collapse into a count. */
const REPORT_MAX_NAMES = 10;

export const realpathOrNull = (p: string): string | null => {
  try { return realpathSync(p); } catch { return null; }
};

const within = (p: string, root: string): boolean => p === root || p.startsWith(root + path.sep);

/** True when some folder on the entry's path (relative to `root`) is a regenerable cache,
 *  or the entry is a symlink named like one (a shared node_modules): removing a link
 *  never touches what it points at. Also true for a byte-identical copy of the main checkout's file. */
export function isRegenerable(root: string, entry: string): boolean {
  const main = mainCheckoutOf(root);
  const c = classify(root, main, entry);
  return c === 'cache' || (c !== 'keep' && main !== null && differingNow(root, main, [entry]).length === 0);
}

/** `dated-copy` and `redated-copy`: a file the size of main's, with the same or another mtime. Only the bytes can
 *  confirm either. */
function classify(root: string, main: string | null, entry: string): 'cache' | 'dated-copy' | 'redated-copy' | 'keep' {
  const parts = entry.split('/');
  if (parts.slice(0, -1).some((d) => REGENERABLE_DIRS.has(d))) return 'cache';
  if (ROOT_CACHES.some((c) => c.match(entry) && c.applies(root))) return 'cache';
  if (!REGENERABLE_DIRS.has(parts[parts.length - 1])) return copyCandidate(root, main, entry) ?? 'keep';
  try { return lstatSync(path.join(root, entry)).isSymbolicLink() ? 'cache' : 'keep'; } catch { return 'keep'; }
}

/** A tree's ignored files that are not caches. Copies of main's files are byte-compared
 *  only when nothing else holds the tree: a held tree drops nothing, and its copies can run
 *  to tens of GB. Those with another mtime are read first, being the likeliest to differ. */
export class NonCacheFiles {
  private readonly held: string[] = [];
  private readonly redated: string[] = [];
  private readonly dated: string[] = [];
  private readonly main: string | null;
  constructor(private readonly root: string) { this.main = mainCheckoutOf(root); }

  /** False when the entry is a folder still to be listed with `addFolder`. */
  add(entry: string): boolean {
    const c = classify(this.root, this.main, entry);
    if (c === 'redated-copy') this.redated.push(entry);
    else if (c === 'dated-copy') this.dated.push(entry);
    else if (c === 'keep') { if (entry.endsWith('/')) return false; this.held.push(entry); }
    return true;
  }

  /** The folder's ignored files from `git ls-files` (`inner`, null when git failed). When git
   *  listed none, the folder itself unless it holds only empty folders, so an unlistable
   *  folder is never passed over. */
  addFolder(folder: string, inner: string | null): void {
    const all = inner === null ? [] : splitZ(inner);
    if (all.length) { for (const f of all) this.add(f); return; }
    if (!(inner !== null && onlyEmptyFolders(path.join(this.root, folder)))) this.held.push(folder);
  }

  /** Reads the copies in place, which can take minutes: never on the hive host's thread. */
  files(): string[] {
    if (this.held.length || this.main === null) return [...this.held];
    const differ = differingNow(this.root, this.main, this.redated);
    return differ.length ? differ : differingNow(this.root, this.main, this.dated);
  }

  /** `files()` answered from `memory`, which reads in the background; null while it is still reading. */
  filesFrom(memory: MainCopyMemory): string[] | null {
    if (this.held.length || this.main === null) return [...this.held];
    return memory.differing(this.root, this.main, [this.redated, this.dated]);
  }
}

interface RootCache {
  match: (entry: string) => boolean;
  /** The tree holds the tool that rebuilds it. */
  applies: (root: string) => boolean;
  regeneratedBy: string;
}

const under = (prefix: string) => (entry: string): boolean => entry === prefix || entry.startsWith(prefix);
const has = (rel: string) => (root: string): boolean => {
  try { return lstatSync(path.join(root, rel)).isFile(); } catch { return false; }
};
const isUnityTree = has('ProjectSettings/ProjectVersion.txt');
/** The gitignored bake output under Assets/_Project: baked scenes, map prefabs and the per-machine map index. */
const BAKE_OUTPUT = /^Assets\/_Project\/(Scenes\/(Bake_|BakeScenes(\.meta$|\/))|(Prefabs|Resources)\/BakedMaps(\.meta$|\/)|Resources\/BakedMapIndex\.asset(\.meta)?$)/;
const packageMainUnderOut = (root: string): boolean => {
  try { return /^(\.\/)?out\//.test(String(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).main ?? '')); } catch { return false; }
};

/** Repo-relative paths a named tool rebuilds, each only where that tool is present. */
export const ROOT_CACHES: readonly RootCache[] = [
  { match: under('Tools/SplatSprites/.cache/'), applies: () => true, regeneratedBy: 'SplatSprites render.sh (Chrome profile) and felt_guides.py (hash-keyed guides)' },
  { match: (e) => under('Tools/SplatSprites/out/')(e) || under('Tools/SplatSprites/engine/points/')(e), applies: has('Tools/SplatSprites/render.sh'), regeneratedBy: 'SplatSprites render.sh and tools/*.py exports' },
  { match: under('.tmp/learn/'), applies: has('scripts/learn-overnight.sh'), regeneratedBy: 'scripts/learn-overnight.sh (scratch nights; adopted models are committed)' },
  { match: under('Builds/'), applies: isUnityTree, regeneratedBy: 'Unity player builds and capture runs; media a card shows is copied into the hive' },
  { match: (e) => e === 'docs/measurements/measure.db', applies: has('scripts/measure-db.py'), regeneratedBy: 'scripts/measure-db.py rebuild' },
  { match: under('out/'), applies: packageMainUnderOut, regeneratedBy: 'electron-vite build' },
  { match: under('dist-next/'), applies: has('local-build.sh'), regeneratedBy: 'local-build.sh build' },
  { match: (e) => !e.includes('/') && /\.(csproj|sln|slnx)$/.test(e), applies: isUnityTree, regeneratedBy: 'Unity project file generation' },
  { match: under('Logs/'), applies: isUnityTree, regeneratedBy: 'Unity writes its logs again on the next run' },
  { match: under('UserSettings/'), applies: isUnityTree, regeneratedBy: 'Unity recreates per-user editor state' },
  { match: under('.vscode/'), applies: isUnityTree, regeneratedBy: 'the Unity editor package writes workspace settings on import' },
  { match: (e) => BAKE_OUTPUT.test(e), applies: isUnityTree, regeneratedBy: 'Generate Bake Scene and BakedMapIndexBuilder (gitignored output)' }
];

/** The main checkout of a linked worktree, or null for a main checkout or anything unreadable. */
export function mainCheckoutOf(root: string): string | null {
  try {
    const m = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(path.join(root, '.git'), 'utf8'));
    if (!m) return null;
    const gitdir = path.resolve(root, m[1]);
    const common = path.resolve(gitdir, readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim());
    if (path.basename(common) !== '.git') return null;
    const main = path.dirname(common);
    return realpathOrNull(main) === realpathOrNull(root) ? null : main;
  } catch { return null; }
}

/** A regular file the same size as the main checkout's: a candidate copy, not yet proof of one.
 *  Null for anything else. */
function copyCandidate(root: string, main: string | null, entry: string): 'dated-copy' | 'redated-copy' | null {
  if (main === null || entry.endsWith('/')) return null;
  try {
    const a = lstatSync(path.join(root, entry)); const b = lstatSync(path.join(main, entry));
    if (!a.isFile() || !b.isFile() || a.size !== b.size) return null;
    return Math.trunc(a.mtimeMs / 1000) === Math.trunc(b.mtimeMs / 1000) ? 'dated-copy' : 'redated-copy';
  } catch { return null; }
}

/** NUL-separated `git ls-files -z` output as entries. */
export const splitZ = (out: string): string[] => out.split('\0').filter(Boolean);

/** `--directory` output lists a folder and folders inside it (`a/` and `a/.cache/`);
 *  keep the outermost so no file is listed twice. */
export function outermostEntries(out: string): string[] {
  const all = splitZ(out);
  return all.filter((e) => !all.some((o) => o !== e && o.endsWith('/') && e.startsWith(o)));
}

/** Quoted, capped list of names for a refusal reason. */
export function quoteNames(names: string[]): string {
  const shown = names.slice(0, REPORT_MAX_NAMES).map((n) => JSON.stringify(n)).join(', ');
  return names.length > REPORT_MAX_NAMES ? `${shown} and ${names.length - REPORT_MAX_NAMES} more` : shown;
}

export const IGNORED_DIRS_ARGS = ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'];
export const IGNORED_FILES_ARGS = (dir: string): string[] => ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', dir];

function onlyEmptyFolders(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true }).every((e) => e.isDirectory() && onlyEmptyFolders(path.join(dir, e.name)));
  } catch { return false; }
}

/** Ignored files that are not regenerable caches, or an error when git could not list them. */
export function ignoredNonCache(root: string, git: (args: string[]) => string | null): { files: string[] } | { error: string } {
  const found = listNonCache(root, git);
  return 'error' in found ? found : { files: found.list.files() };
}

/** The listing behind `ignoredNonCache`, before any copy is compared with main's.
 *  `git` returns stdout or null on failure. Cache folders are never enumerated. */
export function listNonCache(root: string, git: (args: string[]) => string | null): { list: NonCacheFiles } | { error: string } {
  const top = git(IGNORED_DIRS_ARGS);
  if (top === null) return { error: 'git could not list its ignored files' };
  const acc = new NonCacheFiles(root);
  for (const entry of outermostEntries(top)) {
    if (acc.add(entry)) continue;
    const inner = git(IGNORED_FILES_ARGS(entry));
    if (inner === null) return { error: `git could not list the ignored folder ${JSON.stringify(entry)}` };
    acc.addFolder(entry, inner);
  }
  return { list: acc };
}

/** Pids whose working directory is `dir` or below it, or an error when /proc is unreadable. */
export function processCwdsUnder(dir: string): { pids: number[] } | { error: string } {
  const root = realpathOrNull(dir) ?? dir;
  let names: string[];
  try { names = readdirSync('/proc'); } catch { return { error: 'process working directories cannot be read (/proc)' }; }
  const pids: number[] = [];
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    let cwd: string;
    try { cwd = readlinkSync(`/proc/${n}/cwd`); } catch { continue; }
    if (within(cwd.replace(/ \(deleted\)$/, ''), root)) pids.push(Number(n));
  }
  return { pids };
}

/** Registered agents whose cwd is the tree or inside it. */
export function agentsWithCwdUnder(dir: string, agents: Array<{ id: string; cwd?: string }>): string[] {
  const root = realpathOrNull(dir) ?? dir;
  return agents.filter((a) => {
    if (!a.cwd) return false;
    const cwd = realpathOrNull(a.cwd) ?? path.resolve(a.cwd);
    return within(cwd, root);
  }).map((a) => a.id);
}

/** The spellings of `dir` from before its agent was renamed: a card may name it through any link to the scratch folder, so
 *  each starts at the folder that holds the agents'. */
function formerPaths(dir: string, hiveRoot: string | null | undefined): string[] {
  const parts = dir.split(path.sep);
  return parts.flatMap((part, i) => (i ? formerAgentIds(hiveRoot, part).map((old) => ['', parts[i - 1], old, ...parts.slice(i + 1)].join(path.sep)) : []));
}

/** Ids of todo/doing/blocked cards whose text names the tree (either spelling of its path, also as it was before a rename). */
export function openCardsReferencing(tasks: readonly unknown[], dir: string, hiveRoot: string | null | undefined): string[] {
  const needles = [...new Set([dir, realpathOrNull(dir) ?? dir, ...formerPaths(dir, hiveRoot)])].map((p) => JSON.stringify(p).slice(1, -1));
  const ids: string[] = [];
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const card = t as { id?: unknown; status?: unknown };
    if (typeof card.id !== 'string' || !OPEN_STATUSES.has(String(card.status))) continue;
    const text = JSON.stringify(card);
    if (needles.some((n) => text.includes(n))) ids.push(card.id);
  }
  return ids;
}
