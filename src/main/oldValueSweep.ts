import { spawn, spawnSync } from './childProcess';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { disableFsmonitor } from './gitNoFsmonitor';

// One search for a value that was replaced everywhere it is live: an old setting name, a moved path, an id. LIVE_PLACES is
// the one list of where Camp keeps live state. Each place says where it is, how it is read and which parts are history.
// The search takes any values and a match rule; it knows nothing about what they name.

export interface SweepPlaces { harnessHome: string; home: string; userData: string; scratchRoot: string; campRepo: string; vault?: string }
/** Where a value was found: a whole string, a line of text, a file or folder name, a link's target, a database cell. */
export interface SweepHit { text: string; value: string; kind: 'string' | 'text' | 'name' | 'link' }
/** 'live' is a use that should have changed, 'prose' a mention that may stay, null no hit. */
export type SweepMatch = (hit: SweepHit) => 'live' | 'prose' | null;
/** One line that holds a value; line 0 is a name, a link, a database cell or an escaped JSON text, which have no line. */
export interface SweepLine { value: string; line: number; text: string }
/** What leaving a path out does to the answer. gap: it is listed as not searched. history: it may keep the value. elsewhere: read
 *  in this run under another path. fixed: a kind that is never read, listed in one row and safe to leave out. */
export type LeftOutAs = 'gap' | 'history' | 'elsewhere' | 'fixed';
export interface LeftOut { place: string; path: string; why: string; as: LeftOutAs }
/** What an answer without a hit says. It never claims that nothing is left. */
export const NOTHING_FOUND = 'Nothing found in the places read. This does not prove that nothing is left.';
/** `lines` come from searchOldValues alone. */
export interface SweepItem { place: string; path: string; count?: number; lines?: SweepLine[] }
export interface SweepResult { history: SweepItem[]; pending: SweepItem[]; missed: SweepItem[]; unsearched: (SweepItem & { why: string; failed?: true })[];
  /** Every path that was left out, one by one; `unsearched` is the same in rows a reader can take in. */
  leftOut: LeftOut[];
  /** The places that were read with nothing failed in them; the others have a `failed` row. */
  read: string[] }

interface Tables { file: string; where?: string; history: (table: string, column: string, key: string | null) => boolean }
/** `always`: listed even when another place reads the path as text. `failed`: as in Reason. */
interface Stray { path: string; why: string; always?: true; failed?: true }
interface Spec {
  /** Files and folders searched, folders in full. */
  roots: string[];
  /** Folders at the top of `base` that are never opened, as history: transcripts and backups are large and never edited. */
  skip?: string[];
  /** Folders in `skip` whose own subfolders are named by live values. */
  named?: string[];
  /** Folders at the top of `base` that have a place of their own. */
  elsewhere?: string[];
  /** The folder that holds the fixed files of this place. Only the names and links directly in it are read, a backup's as history. */
  top?: string;
  /** Files whose every mention is history, tested on the path below `base`. */
  history?: RegExp;
  base?: string;
  /** Only files that match are live; the rest are notes and mail, which are history. */
  liveOnly?: RegExp;
  /** Git folders of the repositories the repo place reads. A checkout two levels down is not opened: its folder name and link
   *  are read, and it is named as not searched, apart for a repository that is read and for one that is not. */
  checkouts?: () => string[];
  databases?: Tables[];
  /** Tracked files of these git repositories, by git grep; a mention in one is always reported. */
  repos?: string[];
  /** What belongs to this place and cannot be read as a repository. */
  strays?: Stray[];
}
export interface LivePlace { id: string; moves: boolean; read: (p: SweepPlaces) => Spec }

const HIVE_HISTORY = new RegExp([
  '\\.jsonl(\\.\\d+)?$', '^board\\.md$', '^renderer\\.log', '\\.bak', '\\.before-', 'backup$', '(^|/)\\.(done|sent)/',
  '^(research|reviews|vault-inbox|tasks-archive)[/.]', '^agent-(renames|identities)\\.json$', '^agent-rename-(queue|journal)/'
].join('|'));
/** Saved command output tells what was. So do the folders Camp sets aside before it removes them, which are large and never edited. */
const SCRATCH_HISTORY = /(^|\/)camp-tool-output\//;
const SCRATCH_SKIP = ['.holding'];
/** The daily logs, under either name the folder has had. */
const VAULT_HISTORY = /^Daily( Logs)?\//;
const BACKUP = /\.bak|\.before-/;
const HIVE_SKIP = ['backups', 'roster-backups', 'palace-rotations', 'crashes', 'card-attachments'];
/** An agent's own config. Everything else in its folder is notes, mail and saved output. */
const AGENT_CONFIG = /^[^/]+\/(settings\.json|mcp\.json|cursor\.json|identity\.md|\.codex\/config\.toml|\.codex\/(archived_)?sessions)$/;
const CLAUDE_SKIP = ['projects', 'file-history', 'todos', 'tasks', 'shell-snapshots', 'debug', 'backups', 'paste-cache', 'session-env'];
const CODEX_SKIP = ['sessions', 'archived_sessions', 'log'];
const THREAD_COLUMNS = new Set(['rollout_path', 'cwd']);

const hive = (p: SweepPlaces): string => join(p.harnessHome, 'hive');
const under = (dir: string, names: readonly string[]): string[] => names.map((n) => join(dir, n));
const list = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };
const isFolder = (path: string): boolean => { try { return lstatSync(path).isDirectory(); } catch { return false; } };
/** A link that leads nowhere is there. */
const isThere = (path: string): boolean => { try { lstatSync(path); return true; } catch { return false; } };
/** A socket, pipe or device. Grep fails on one it is given by name, and the whole place would count as unread. */
const isDevice = (path: string): boolean => { try { const s = lstatSync(path); return !s.isFile() && !s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } };
/** A link that leads to a folder. Grep opens one it is given by name, and reads what is outside the place. */
const isFolderLink = (path: string): boolean => { try { return lstatSync(path).isSymbolicLink() && statSync(path).isDirectory(); } catch { return false; } };
const isCheckout = (path: string): boolean => existsSync(join(path, '.git'));
/** The git checkouts two levels below the roots: scratch/<agent>/<checkout>. */
const checkoutsBelow = (roots: string[]): string[] => roots.flatMap((r) => list(r).flatMap((d) => list(join(r, d)).map((n) => join(r, d, n)))).filter(isCheckout);
/** How many paths one row names; the rest are counted. */
const NAMED = 3;
const isBelow = (dir: string, path: string): boolean => path.startsWith(dir.endsWith('/') ? dir : `${dir}/`);
const linkOf = (path: string): string | null => { try { return readlinkSync(path); } catch { return null; } };
const realPath = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
const never = (): boolean => false;

/** The files directly in userData; its folders are browser caches, apart from the themes, which have their own place. */
const userFiles = (p: SweepPlaces): string[] => list(p.userData).filter((n) => /\.json$/.test(n)).map((n) => join(p.userData, n));

/** The git folder a checkout belongs to, shared by all its worktrees; null when its .git leads nowhere. */
function gitFolderOf(checkout: string): string | null {
  try {
    const at = realpathSync(join(checkout, '.git'));
    const own = statSync(at).isDirectory() ? at : resolve(checkout, /^gitdir: (.*)$/m.exec(readFileSync(at, 'utf8'))?.[1] ?? '');
    const shared = join(own, 'commondir');
    return realpathSync(existsSync(shared) ? resolve(own, readFileSync(shared, 'utf8').trim()) : own);
  } catch { return null; }
}

const deviceOf = (path: string): number | null => { try { return statSync(path).dev; } catch { return null; } };
/** What makes a folder a repository for git. A `.git` folder with none of them is no repository to git either. */
const REPOSITORY_PARTS = ['HEAD', 'objects', 'refs'] as const;
/** Whether a `.git` entry was made as a repository: a file that points to one, or a folder with a part of one. */
function isRepositoryEntry(entry: string): boolean {
  try { return !lstatSync(entry).isDirectory() || REPOSITORY_PARTS.some((part) => isThere(join(entry, part))); } catch { return false; }
}
/** The nearest folder at or above `dir` whose `.git` was made as a repository, broken or not; null when there is none.
 *  Like git, it does not look above the file system that `dir` is on. */
function checkoutAbove(dir: string): string | null {
  const device = deviceOf(dir);
  for (let at = realPath(dir); deviceOf(at) === device; at = dirname(at)) {
    if (isRepositoryEntry(join(at, '.git'))) return at;
    if (dirname(at) === at) break;
  }
  return null;
}

/** Camp's own repository and the one of every folder an agent works in, once each, by its git folder; and the folders that are
 *  in no repository. A folder an agent worked in that is gone holds nothing. */
function repositories(p: SweepPlaces): { found: Map<string, string>; strays: Stray[] } {
  let cwds: string[] = [];
  const strays: Stray[] = [];
  const registry = join(hive(p), 'registry.json');
  try {
    const v = JSON.parse(readFileSync(registry, 'utf8')) as { agents?: Record<string, { cwd?: unknown }> };
    cwds = Object.values(v.agents ?? {}).flatMap((a) => (typeof a?.cwd === 'string' ? [a.cwd] : []));
  } catch {
    // The hive place reads the file as text, broken or not, so only this row says that the folders are unknown.
    if (isThere(registry)) strays.push({ path: registry, why: 'cannot be read as a list of agents, so their repositories are unknown', always: true, failed: true });
  }
  // The hive, ~/.claude and the vault are repositories too, with their own place and their own history. Git names the real path.
  const ownPlace = new Set([hive(p), join(p.home, '.claude'), ...(p.vault ? [p.vault] : [])].map(realPath));
  const seen = new Map<string, string>();
  if (p.campRepo && !existsSync(p.campRepo)) strays.push({ path: p.campRepo, why: ABSENT, failed: true });
  for (const dir of new Set([p.campRepo, ...cwds])) {
    if (!dir || !existsSync(dir)) continue;
    const r = git(dir, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir');
    const [top, common] = r.stdout.trim().split('\n');
    const opened = r.status === 0 && !!top && !!common;
    const above = checkoutAbove(dir);
    // Git says "not a git repository" for a broken .git too, and may answer with a repository further up instead.
    if (!opened && !above) strays.push({ path: dir, why: 'a folder an agent works in, in no git repository' });
    else if (!opened || (above && realPath(top) !== above)) strays.push({ path: dir, why: NOT_OPENED + (opened ? '' : reasonOf(r.problem)), always: true, failed: true });
    else if (!seen.has(common) && !ownPlace.has(top)) seen.set(common, top);
  }
  return { found: seen, strays };
}

export const LIVE_PLACES: readonly LivePlace[] = [
  { id: 'repo', moves: false, read: (p) => { const { found, strays } = repositories(p); return { roots: [], repos: [...found.values()], strays }; } },
  { id: 'hive', moves: true, read: (p) => ({ roots: [hive(p)], base: hive(p), skip: under(hive(p), HIVE_SKIP), elsewhere: [join(hive(p), 'agents')], history: HIVE_HISTORY }) },
  { id: 'roster', moves: true, read: (p) => ({ roots: [join(p.harnessHome, 'roster.json')], top: p.harnessHome }) },
  { id: 'config', moves: true, read: (p) => ({ roots: userFiles(p), top: p.userData }) },
  { id: 'agent-folders', moves: true, read: (p) => ({ roots: [join(hive(p), 'agents')], base: join(hive(p), 'agents'), liveOnly: AGENT_CONFIG }) },
  { id: 'scratch', moves: true, read: (p) => ({ roots: [p.scratchRoot], base: p.scratchRoot, skip: under(p.scratchRoot, SCRATCH_SKIP), checkouts: () => [...repositories(p).found.keys()], history: SCRATCH_HISTORY }) },
  { id: 'claude', moves: true, read: (p) => ({ roots: [join(p.home, '.claude'), join(p.home, '.claude.json')], base: join(p.home, '.claude'),
    skip: under(join(p.home, '.claude'), CLAUDE_SKIP), named: under(join(p.home, '.claude'), ['projects']), history: /\.jsonl$|backup/ }) },
  { id: 'codex', moves: true, read: (p) => ({ roots: [join(p.home, '.codex')], base: join(p.home, '.codex'),
    skip: under(join(p.home, '.codex'), CODEX_SKIP), named: under(join(p.home, '.codex'), ['sessions', 'archived_sessions']), history: /\.(jsonl|log)$/ }) },
  { id: 'theme-packs', moves: false, read: (p) => ({ roots: [join(p.userData, 'themes')] }) },
  { id: 'vault', moves: false, read: (p) => (p.vault ? { roots: [p.vault], base: p.vault, history: VAULT_HISTORY } : { roots: [] }) },
  { id: 'palace', moves: true, read: (p) => ({
    roots: [join(p.harnessHome, 'palace-stage')], base: p.harnessHome, history: /^palace-stage\/[^/]+\/./,
    databases: [{ file: join(p.harnessHome, 'palace', 'chroma.sqlite3'), where: 'embedding_metadata', history: (_t, _c, key) => key !== 'wing' && key !== 'source_file' }]
  }) },
  { id: 'databases', moves: true, read: (p) => ({
    roots: [join(p.harnessHome, 'tunnels.json')],
    databases: [
      { file: join(p.userData, 'harness.db'), history: never },
      { file: join(p.harnessHome, 'hallways.sqlite3'), history: never },
      ...list(join(hive(p), 'agents')).flatMap((id) => list(join(hive(p), 'agents', id, '.codex')).filter((n) => /^state_\d+\.sqlite$/.test(n))
        .map((n) => ({ file: join(hive(p), 'agents', id, '.codex', n), history: (_t: string, column: string) => !THREAD_COLUMNS.has(column) })))
    ]
  }) }
];

/** Folders left out of every place: git's own (branches and commits are history) and what a tool rebuilds. A Library is
 *  Unity's when Assets is beside it; any other is a gap. */
export const SKIPPED_FOLDERS = ['.git', 'node_modules', 'Library'];
const UNITY_LIBRARY = 'Library';
const DEVICES = 'sockets, pipes and devices';
/** What is never read, in the words of the one row that names it. docs/design/old-value-check.md says why each is safe. */
export const NEVER_READ = [...SKIPPED_FOLDERS, DEVICES];
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
/** grep and git grep: 0 found, 1 nothing found, 2 or more a problem. */
const GREP_NONE = 1;
/** How deep names are read inside a skipped folder: sessions/<app>/<hash>/<owner> is the deepest named one. */
const NAME_DEPTH = 4;

/** `late`: stopped when the time was up; stdout is what it had found by then. */
interface Ran { status: number | null; stdout: string; problem: string | null; late?: boolean }
/** A step of the search: a command to run, or null, where a search that is out of time may stop. */
type Step = { command: string; args: string[] } | null;
type Steps<T = void> = Generator<Step, T, Ran>;

const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env, LC_ALL: 'C' } as NodeJS.ProcessEnv;
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  disableFsmonitor(env);
  return env;
};
/** Every line but those on a file that went away during the read: it holds nothing any more. */
const complaint = (stderr: string): string | null => stderr.split('\n').filter((l) => l.trim() && !/No such file or directory/.test(l)).join('\n') || null;
/** The path and the reason in a line of grep or find. */
const COMPLAINT = /^(?:grep|find): '?(\/.*?)'?: ([^:]+)$/;

function run(command: string, args: string[]): Ran {
  const r = spawnSync(command, args, { encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES, env: cleanEnv() });
  return { status: r.status, stdout: r.stdout ?? '', problem: r.error?.message ?? (r.signal ? `stopped by ${r.signal}` : complaint(r.stderr ?? '')) };
}
const git = (cwd: string, ...args: string[]): ReturnType<typeof run> => run('git', ['-C', cwd, ...args]);
const each = (flag: string, values: readonly string[]): string[] => values.flatMap((v) => [flag, v]);
const globSafe = (v: string): string => v.replace(/[*?[\]\\]/g, '\\$&');

/** The strongest reading of any value in one string. */
function readString(text: string, kind: SweepHit['kind'], values: readonly string[], matches: SweepMatch): 'live' | 'prose' | null {
  let prose = false;
  for (const value of values) {
    const m = matches({ text, value, kind });
    if (m === 'live') return m;
    prose ||= m === 'prose';
  }
  return prose ? 'prose' : null;
}

/** A JSON text is read string by string, so prose in one field and an exact value in another are told apart. */
function readContent(text: string, values: readonly string[], matches: SweepMatch): 'live' | 'prose' | null {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return readString(text, 'text', values, matches); }
  let found: 'prose' | null = null;
  const stack: unknown[] = [parsed];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === 'string') {
      const m = readString(v, 'string', values, matches);
      if (m === 'live') return m;
      found = m ?? found;
    } else if (Array.isArray(v)) { for (const x of v) stack.push(x); }
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) stack.push(k, x);
  }
  return found;
}

/** A folder a search never opens, because it is history; and a place that does not exist. Neither is an unread place. */
export const NOT_READ = 'history, not read';
export const ABSENT = 'not there';
const NOT_OPENED = 'a repository that git could not open';
/** The first line of what a command complained about, to end a reason with. */
const reasonOf = (problem: string | null): string => (problem ? ': ' + problem.split('\n')[0].replace(/^fatal: /, '') : '');
/** Why a path is left out. With `many` the paths of one folder share a row, with `wide` those of the whole place do. `failed`: a
 *  listed place, or a part of it, that the search tried to read and could not, or did not finish. */
interface Reason { why: string; as: LeftOutAs; one?: string; many?: string; wide?: true; failed?: true }
const gap = (why: string): Reason => ({ why, as: 'gap' });
const failed = (why: string): Reason => ({ ...gap(why), failed: true });
const HISTORY: Reason = { why: NOT_READ, as: 'history' };
const NOTES: Reason = { why: 'notes and mail, not counted', as: 'history' };
const ELSEWHERE: Reason = { why: 'read under another path', as: 'elsewhere' };
/** Nothing reads the checkout's repository, or the repo place reads that repository's own checkout only. */
const UNREAD_REPOSITORY: Reason = { ...gap('of repositories that are not searched'), one: 'git checkout', many: 'git checkouts' };
const OWN_WORK: Reason = { ...gap('whose own work is not searched (another branch, uncommitted and untracked files)'), one: 'git checkout', many: 'git checkouts' };
const OUTSIDE: Reason = { ...gap('to what no place searches'), one: 'link', many: 'links', wide: true };
const NO_PLACE: Reason = { ...gap('that no place searches'), one: 'file or folder', many: 'files and folders', wide: true };
const UNTRACKED: Reason = { ...gap('git does not track'), one: 'file or folder', many: 'files and folders', wide: true };
const SUBMODULE: Reason = { ...gap('whose own files are not searched'), one: 'submodule', many: 'submodules', wide: true };
const OTHER_LIBRARY: Reason = { ...gap("not beside a Unity project's Assets"), one: 'Library folder', many: 'Library folders', wide: true };
const LINES_PER_FILE = 5;
const LINE_CHARS = 200;

/** The first lines that hold a value, each value once at least. */
function linesOf(lines: Iterable<[number, string]>, values: readonly string[], matches: SweepMatch): SweepLine[] {
  const first: SweepLine[] = [];
  const seen = new Set<string>();
  for (const [line, text] of lines) {
    for (const value of values) {
      if ((first.length >= LINES_PER_FILE && seen.has(value)) || !text.includes(value) || matches({ text, value, kind: 'text' }) !== 'live') continue;
      const from = Math.max(0, text.indexOf(value) - LINE_CHARS / 2);
      seen.add(value);
      first.push({ value, line, text: text.slice(from, from + LINE_CHARS).trim() });
    }
  }
  return first;
}
const numbered = (text: string): [number, string][] => text.split('\n').map((l, i) => [i + 1, l]);

interface Detail { count?: number; lines?: SweepLine[] }

class Search {
  private readonly out: Pick<SweepResult, 'history' | 'missed'> = { history: [], missed: [] };
  private readonly left = new Map<string, { item: LeftOut; reason: Reason; from: string }>();
  /** What grep was given by name: it opens a link to a file among these, and no other link. */
  private readonly given = new Set<string>();
  /** Real paths that a place reads, or accounts for itself. isCovered() says what a path in them counts for. */
  private readonly covered: { id: string; path: string; own: boolean }[];
  private known: Set<string> | null = null;
  /** Places whose history was not counted to the end. */
  readonly uncounted = new Set<string>();
  /** `detail`: with lines, and with history read last, so that a slow transcript never keeps a live file from being read. */
  constructor(readonly specs: ReadonlyMap<string, Spec>, private readonly values: readonly string[], private readonly matches: SweepMatch, private readonly detail = false) {
    this.covered = [...specs].flatMap(([id, s]) => [...s.roots, ...(s.repos ?? []), ...(s.databases ?? []).flatMap((d) => [d.file, `${d.file}-wal`, `${d.file}-shm`])]
      .filter((path) => existsSync(path)).map((path) => ({ id, path: realPath(path), own: !!s.liveOnly })));
  }

  /** The one way to leave a path out. It is recorded with the reason, and the answer is always true, so a filter reads
   *  `isX(path) && this.leaveOut(...)` and nothing can be dropped in silence. */
  leaveOut(place: string, path: string, reason: Reason): true {
    const spec = this.specs.get(place);
    const from = !reason.wide ? dirname(path) : spec?.repos?.find((r) => isBelow(r, path)) ?? [spec?.top, spec?.base, ...(spec?.roots ?? [])].find((r) => r && isBelow(r, path)) ?? dirname(path);
    const key = [place, path, reason.why].join('\0');
    if (!this.left.has(key)) this.left.set(key, { item: { place, path, why: reason.why, as: reason.as }, reason, from });
    return true;
  }

  result(): SweepResult {
    const all = [...this.left.values()];
    const unsearched: SweepResult['unsearched'] = [];
    const groups = new Map<string, typeof all>();
    for (const l of all) {
      if (l.item.as !== 'gap' && l.reason !== HISTORY) continue;
      if (!l.reason.many) { unsearched.push({ place: l.item.place, path: l.item.path, why: l.item.why, ...(l.reason.failed ? { failed: true as const } : {}) }); continue; }
      const key = [l.item.place, l.from, l.item.why].join('\0');
      groups.set(key, [...(groups.get(key) ?? []), l]);
    }
    for (const group of groups.values()) {
      const [{ item, reason, from }] = group;
      const names = group.slice(0, NAMED).map((l) => relative(from, l.item.path)).join(', ');
      const more = group.length - NAMED;
      unsearched.push({ place: item.place, path: from, why: `${group.length} ${group.length === 1 ? reason.one : reason.many} ${reason.why}: ${names}${more > 0 ? ` and ${more} more` : ''}` });
    }
    const failures = new Set(unsearched.filter((u) => u.failed).map((u) => u.place));
    const read = [...this.specs].filter(([id]) => !failures.has(id)).map(([id, s]) => (s.repos?.length ? `${id} (${s.repos.join(', ')})` : id));
    return { ...this.out, pending: [], unsearched, leftOut: all.map((l) => l.item), read };
  }

  /** What is directly in a folder. One that cannot be read is left out. */
  private entries(id: string, dir: string): string[] {
    try { return readdirSync(dir).map((n) => join(dir, n)); } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') this.leaveOut(id, dir, failed(code === 'EACCES' ? 'Permission denied' : String(e)));
      return [];
    }
  }

  /** What no search opens, wherever it is: a skipped folder, a device, and a link whose target is not opened from here. */
  private passedOver(id: string, spec: Spec, path: string): boolean {
    const name = basename(path);
    if (SKIPPED_FOLDERS.includes(name) && (isFolder(path) || isFolderLink(path))) {
      const isUnitys = name !== UNITY_LIBRARY || isFolder(join(dirname(path), 'Assets'));
      return this.leaveOut(id, path, isUnitys ? { why: name, as: 'fixed' } : this.isInHistory(spec, path) ? NOTES : OTHER_LIBRARY);
    }
    return isDevice(path) ? this.leaveOut(id, path, { why: DEVICES, as: 'fixed' }) : this.unopenedLink(id, spec, path);
  }

  /** Grep follows no link below a folder it reads. What the link leads to is read where it is, or nobody reads it. A link that
   *  leads nowhere holds only its name and target, which names() reads. */
  private unopenedLink(id: string, spec: Spec, path: string): boolean {
    if (linkOf(path) === null || this.given.has(path)) return false;
    let target: string;
    try { statSync(path); target = realpathSync(path); } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP' && this.leaveOut(id, path, failed(`a link that cannot be followed: ${code}`));
    }
    return this.leaveOut(id, path, this.isInHistory(spec, path) ? NOTES : this.isCovered(id, target) ? ELSEWHERE : OUTSIDE);
  }

  /** The path is history, or everything below it would be. */
  private isInHistory(spec: Spec, path: string): boolean {
    return (spec.skip ?? []).some((s) => isBelow(s, path)) || this.isHistory(spec, path) || !!spec.history?.test(`${relative(spec.base ?? '/', path)}/`);
  }

  /** A place reads the target. A root does not answer for a folder in it that has a place of its own, and an agent's folder
   *  answers to other places only for the config files that are read as live. */
  private isCovered(id: string, target: string): boolean {
    const holds = (dir: string): boolean => dir === target || isBelow(dir, target);
    return this.covered.some((c) => {
      if (!holds(c.path)) return false;
      const spec = this.specs.get(c.id);
      if (spec?.elsewhere?.some((e) => holds(realPath(e)))) return false;
      return !c.own || c.id === id || (!isFolder(target) && !!spec?.liveOnly?.test(relative(c.path, target)));
    });
  }

  /** A command's complaints, each on the path it names. */
  private trouble(id: string, path: string, problem: string): void {
    for (const line of problem.split('\n')) {
      const [, at, why] = COMPLAINT.exec(line) ?? [];
      this.leaveOut(id, at ?? path, failed(why ?? line));
    }
  }

  private put(place: string, path: string, reading: 'live' | 'prose' | null, more: Detail = {}): void {
    if (!reading) return;
    this.out[reading === 'live' ? 'missed' : 'history'].push({ place, path, ...more });
  }

  /** The values a text without line numbers holds. */
  private whole(text: string, holds: (value: string) => boolean): Detail {
    return this.detail ? { lines: this.values.filter(holds).map((value) => ({ value, line: 0, text })) } : {};
  }

  *place(id: string, spec: Spec): Steps {
    const roots = spec.roots.filter((r) => existsSync(r) || this.gone(id, r));
    for (const s of spec.skip ?? []) if (existsSync(s)) this.leaveOut(id, s, HISTORY);
    for (const s of spec.elsewhere ?? []) if (existsSync(s)) this.leaveOut(id, s, ELSEWHERE);
    // A folder that holds places is accounted for by strangers().
    const tops = [...this.specs.values()].flatMap((s) => (s.top ? [realPath(s.top)] : []));
    for (const s of spec.strays ?? []) if (s.always || (!this.isCovered(id, realPath(s.path)) && !tops.includes(realPath(s.path)))) this.leaveOut(id, s.path, s.failed ? failed(s.why) : gap(s.why));
    const broken = spec.top ? this.strangers(id, spec.top) : [];
    if (roots.length) yield* this.files(id, this.tops(id, roots, spec, 'live'), spec);
    yield* this.names(id, roots, spec, broken);
    for (const d of spec.databases ?? []) if (existsSync(d.file) || this.gone(id, d.file)) yield* this.database(id, d);
    for (const repo of spec.repos ?? []) yield* this.repo(id, repo);
    // A repository that is there and failed has its own row; "not there" beside it would be wrong.
    if (!spec.roots.length && !spec.databases?.length && !spec.repos?.length && !spec.strays?.some((s) => s.failed)) this.leaveOut(id, id, failed(ABSENT));
  }

  /** What is directly in Camp's home and data folder beside the files of the places: no place reads it. A folder that holds
   *  something a place reads is looked into. Returns the links that lead nowhere, at any depth: names() reads name and target. */
  private strangers(id: string, dir: string): string[] {
    const broken: string[] = [];
    for (const path of this.entries(id, dir)) {
      const real = realPath(path);
      if (this.isCovered('', real) || this.covered.some((c) => c.path === real)) continue; // read by its own place
      if (BACKUP.test(basename(path))) this.leaveOut(id, path, NOTES);
      else if (isFolder(path) && this.covered.some((c) => isBelow(real, c.path))) broken.push(...this.strangers(id, path));
      else if (linkOf(path) !== null && !existsSync(path)) broken.push(path);
      else this.leaveOut(id, path, isDevice(path) ? { why: DEVICES, as: 'fixed' } : NO_PLACE);
    }
    return broken;
  }

  /** The history of a place, counted after everything live was read. */
  *history(id: string, spec: Spec): Steps {
    const tops = this.tops(id, spec.roots.filter((r) => existsSync(r)), spec, 'history');
    this.uncounted.add(id);
    if (tops.length && !spec.liveOnly) yield* this.files(id, tops, spec);
    if (!spec.liveOnly) this.uncounted.delete(id);
  }

  private gone(id: string, path: string): false {
    this.leaveOut(id, path, failed(isThere(path) ? 'a link to a file that is not there' : ABSENT));
    return false;
  }

  private isHistory(spec: Spec, file: string): boolean {
    const rel = relative(spec.base ?? '/', file);
    return !!spec.history?.test(rel) || (!!spec.liveOnly && !spec.liveOnly.test(rel));
  }

  /** What is looked at in an agent's own folder with detail: the folder, what is directly in it and in its .codex. The text
   *  search and the name search both take this one list. */
  private level(id: string, root: string, spec: Spec): string[] {
    if (spec.base !== root) return [root];
    const inside = (dir: string): string[] => this.entries(id, dir).filter((f) => linkOf(f) !== null ? !isFolderLink(f) || !!this.passedOver(id, spec, f) : !this.passedOver(id, spec, f));
    return inside(root).flatMap((d) => [d, ...(isFolder(d) ? [...inside(d), ...inside(join(d, '.codex'))] : [])]);
  }

  /** What grep is given. It leaves folders out by name at any depth, so the skipped ones are left out here instead. A link to
   *  a folder is left out as well: grep follows no link below a folder it reads, and names() reads the link's name and target. */
  private tops(id: string, roots: string[], spec: Spec, want: 'live' | 'history'): string[] {
    const skip = new Set(spec.skip ?? []);
    const elsewhere = new Set(spec.elsewhere ?? []);
    const known = spec.checkouts ? (this.known ??= new Set(spec.checkouts().map(realPath))) : new Set<string>();
    const isOut = (f: string): boolean => (skip.has(f) && this.leaveOut(id, f, HISTORY)) || (elsewhere.has(f) && this.leaveOut(id, f, ELSEWHERE))
      || ((linkOf(f) === null || isFolderLink(f)) && this.passedOver(id, spec, f));
    const inside = (dir: string): string[] => this.entries(id, dir).filter((f) => !isOut(f));
    // A checkout is not opened: the repo place reads a repository once, however many checkouts it has. Each still has a branch
    // and files of its own.
    const isLeftCheckout = (f: string): boolean => isCheckout(f) && this.leaveOut(id, f, known.has(gitFolderOf(f) ?? '') ? OWN_WORK : UNREAD_REPOSITORY);
    const noCheckouts = (r: string): string[] => inside(r).flatMap((d) => (isFolder(d) ? inside(d).filter((f) => !isLeftCheckout(f)) : [d]));
    if (!this.detail) return roots.flatMap((r) => (spec.base !== r ? [r] : spec.checkouts ? noCheckouts(r) : skip.size + elsewhere.size ? inside(r) : [r]));
    const old = (path: string): boolean => this.isHistory(spec, path) || (isFolder(path) && !!spec.history?.test(`${relative(spec.base ?? '/', path)}/`));
    return roots.flatMap((r) => {
      if (spec.base !== r) return want === 'live' ? [r] : [];
      // Notes and mail are left out for good; everywhere else what is old here is read by the search for history.
      const isNote = (f: string): boolean => (isFolder(f) ? dirname(f) !== r && basename(f) !== '.codex' : old(f)) && this.leaveOut(id, f, NOTES);
      if (spec.liveOnly) return want === 'live' ? this.level(id, r, spec).filter((f) => !isNote(f) && !isFolder(f) && !isFolderLink(f)) : [];
      if (spec.checkouts) return noCheckouts(r).filter((f) => old(f) === (want === 'history'));
      return inside(r).filter((f) => old(f) === (want === 'history'));
    });
  }

  private *files(id: string, tops: string[], spec: Spec): Steps {
    if (!tops.length) return;
    for (const t of tops) this.given.add(t);
    const r = yield { command: 'grep', args: ['-rlIZF', '--devices=skip', ...SKIPPED_FOLDERS.map((n) => `--exclude-dir=${n}`), ...each('-e', this.values), '--', ...tops] };
    if (r.problem) this.trouble(id, this.detail ? tops[0] : spec.roots[0], r.problem);
    for (const file of r.stdout.split('\0').filter(Boolean)) {
      if (this.isHistory(spec, file)) { this.put(id, file, 'prose'); continue; }
      let text: string;
      try { text = readFileSync(file, 'utf8'); } catch (e) { if (existsSync(file)) this.leaveOut(id, file, failed(String(e))); continue; }
      this.putText(id, file, text, readContent);
      // What a stopped grep had found is read to the end: the search stops at the next step.
      if (!r.late) yield null;
    }
    if (r.late) yield null;
  }

  /** With detail a file is live by its lines. A JSON text whose value is escaped has none, and is read string by string. */
  private putText(id: string, file: string, text: string, read: typeof readContent): void {
    const reading = read(text, this.values, this.matches);
    if (!this.detail || reading !== 'live') { this.put(id, file, reading, {}); return; }
    const lines = linesOf(numbered(text), this.values, this.matches);
    this.put(id, file, 'live', lines.length ? { lines } : this.whole('', (v) => read(text, [v], this.matches) === 'live'));
  }

  /** Names and link targets, which no text search sees. `broken`: links found outside the roots that lead nowhere. */
  private *names(id: string, roots: string[], spec: Spec, broken: string[]): Steps {
    const narrow = this.detail && !!spec.liveOnly;
    // Not walked: an agent's own folder with detail, the fixed files, and a root that is a link, whose own target find does not see.
    const level = narrow ? roots.flatMap((r) => this.level(id, r, spec)) : [];
    // A checkout is cut out of the walk, so its own name and link are read here.
    const listed = [...level, ...roots, ...broken, ...(spec.checkouts ? checkoutsBelow(roots) : []), ...(spec.databases ?? []).map((d) => d.file), ...(spec.top ? under(spec.top, list(spec.top)) : [])]
      .filter((path) => { const target = linkOf(path); return this.values.some((v) => basename(path).includes(v) || target?.includes(v)); });
    const walked = narrow ? [] : yield* this.walk(id, roots, spec);
    for (const path of new Set([...walked, ...listed])) {
      const target = linkOf(path);
      const below = (s: string): boolean => path !== s && !relative(s, path).startsWith('..');
      const readings = [readString(basename(path), 'name', this.values, this.matches), target ? readString(target, 'link', this.values, this.matches) : null];
      const reading = readings.includes('live') ? 'live' : readings.includes('prose') ? 'prose' : null;
      const old = (spec.skip ?? []).some(below) ? !((spec.named ?? []).some(below) && isFolder(path)) : !target && dirname(path) !== spec.base && (this.isHistory(spec, path) || (dirname(path) === spec.top && BACKUP.test(basename(path))));
      const holds = (v: string): boolean => readString(basename(path), 'name', [v], this.matches) === 'live' || (!!target && readString(target, 'link', [v], this.matches) === 'live');
      this.put(id, path, reading && old ? 'prose' : reading, this.whole(target ? `link to ${target}` : 'its name', holds));
    }
  }

  /** Every path below the roots that find sees a value in, and every link, device and skipped folder: what grep passes over on
   *  its own is left out here. Scratch is walked without its checkouts. */
  private *walk(id: string, roots: string[], spec: Spec): Steps<string[]> {
    const branches = spec.checkouts ? checkoutsBelow(roots) : [];
    if (!roots.length) return [];
    const deep = [...[...(spec.elsewhere ?? []), ...branches].map(globSafe), ...(spec.skip ?? []).map((s) => globSafe(s) + '/*'.repeat(NAME_DEPTH))].flatMap((path) => ['-o', '-path', path]).slice(1);
    const wanted = this.values.flatMap((v) => ['-o', '-name', `*${globSafe(v)}*`, '-o', '-lname', `*${globSafe(v)}*`]).slice(1);
    const passed = ['l', 's', 'p', 'b', 'c'].flatMap((type) => ['-o', '-type', type]);
    const prune = [...(deep.length ? ['(', ...deep, ')', '-prune', '-o'] : []), '(', ...SKIPPED_FOLDERS.flatMap((n) => ['-o', '-name', n]).slice(1), ')', '-prune', '-print0', '-o'];
    // -H: a root that is a link is entered, as grep does; links found below it are not followed.
    const r = yield { command: 'find', args: ['-H', ...roots, ...prune, '(', ...wanted, ...passed, ')', '-print0'] };
    if (r.problem) this.trouble(id, roots[0], r.problem);
    const paths = r.stdout.split('\0').filter(Boolean);
    for (const path of paths) if (!roots.includes(path)) this.passedOver(id, spec, path);
    return paths;
  }

  private *database(id: string, d: Tables): Steps {
    let db: InstanceType<typeof Database> | null = null;
    try {
      db = new Database(d.file, { readonly: true, fileMustExist: true });
      const tables = (db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string; sql: string | null }[])
        .filter((t) => (d.where ? t.name === d.where : !/^CREATE VIRTUAL/i.test(t.sql ?? '')));
      const q = (name: string): string => `"${name.replaceAll('"', '""')}"`;
      for (const t of tables) {
        yield null;
        const columns = (db.prepare(`PRAGMA table_info(${q(t.name)})`).all() as { name: string; type: string }[]).filter((c) => /TEXT|CHAR|JSON|^$/i.test(c.type));
        // A table of key and value columns is read by key: the key says what the value is.
        const keyed = columns.some((c) => c.name === 'key') && columns.some((c) => c.name === 'string_value');
        for (const c of keyed ? columns.filter((x) => x.name !== 'key') : columns) {
          const counts = new Map<string, number>();
          const held = new Set<string>();
          const rows = db.prepare(`SELECT ${keyed ? 'key' : 'NULL'} AS k, ${q(c.name)} AS v FROM ${q(t.name)} WHERE ${this.values.map(() => `instr(${q(c.name)}, ?) > 0`).join(' OR ')}`)
            .all(...this.values) as { k: string | null; v: unknown }[];
          for (const row of rows) {
            const reading = readContent(String(row.v), this.values, this.matches);
            if (!reading) continue;
            const name = `${reading === 'live' && !d.history(t.name, c.name, row.k) ? 'live' : 'prose'} ${row.k ?? c.name}`;
            counts.set(name, (counts.get(name) ?? 0) + 1);
            if (this.detail) for (const v of this.values) if (readContent(String(row.v), [v], this.matches) === 'live') held.add(v);
          }
          for (const [name, n] of counts) {
            const at = name.indexOf(' ');
            this.put(id, `${d.file}#${t.name}.${name.slice(at + 1)}`, name.slice(0, at) as 'live' | 'prose', { count: n, ...this.whole(`${n} rows`, (v) => held.has(v)) });
          }
        }
      }
    } catch (e) {
      if (e instanceof OutOfTime) throw e;
      this.leaveOut(id, d.file, failed(e instanceof Error ? e.message : String(e)));
    } finally { db?.close(); }
  }

  private *repo(id: string, repo: string): Steps {
    const r = yield { command: 'git', args: ['-C', repo, 'grep', '-lzIF', '--full-name', ...each('-e', this.values), '--', ':/'] };
    // What a stopped command had found is read: the search stops at the next step, and the place is named as stopped.
    if (!r.late && r.status !== 0 && r.status !== GREP_NONE) { this.leaveOut(id, repo, failed(r.problem ?? 'git grep failed')); return; }
    if (r.problem) this.trouble(id, repo, r.problem);
    for (const rel of r.stdout.split('\0').filter(Boolean)) {
      const file = isAbsolute(rel) ? rel : join(repo, rel);
      let text: string;
      try { text = readFileSync(file, 'utf8'); } catch (e) { if (existsSync(file)) this.leaveOut(id, file, failed(String(e))); continue; } // or deleted in the working tree
      this.putText(id, file, text, (s, values, matches) => readString(s, 'text', values, matches) && 'live');
    }
    const listed = yield { command: 'git', args: ['-C', repo, 'ls-files', '-s', '-z', '--full-name', '--', ':/'] };
    if (!listed.late && listed.status !== 0) { this.leaveOut(id, repo, failed(listed.problem ?? 'git ls-files failed')); return; }
    const carries = (text: string): boolean => this.values.some((v) => text.includes(v));
    const named = new Set<string>();
    for (const { mode, path } of gitRows(listed.stdout)) {
      const target = mode === LINK_MODE ? linkOf(join(repo, path)) : null;
      if (target) this.unopenedLink(id, { roots: [] }, join(repo, path));
      if (mode === SUBMODULE_MODE) this.leaveOut(id, join(repo, path), SUBMODULE);
      if (target && carries(target)) this.put(id, join(repo, path), readString(target, 'link', this.values, this.matches) && 'live', this.whole(`link to ${target}`, (v) => !!readString(target, 'link', [v], this.matches)));
      if (!carries(path)) continue;
      // A folder is one row, however many files are in it.
      const parts = path.split('/');
      const at = parts.map((_, i) => parts.slice(0, i + 1).join('/')).find((p) => carries(p) && readString(p, 'name', this.values, this.matches));
      if (!at || named.has(at) || !isThere(join(repo, at))) continue; // deleted in the working tree
      named.add(at);
      this.put(id, join(repo, at), 'live', this.whole('its name', (v) => !!readString(at, 'name', [v], this.matches)));
    }
    // Ignored ones too. A folder with nothing tracked in it is one row.
    const others = yield { command: 'git', args: ['-C', repo, 'ls-files', '-o', '--directory', '-z', '--full-name', '--', ':/'] };
    if (!others.late && others.status !== 0) this.leaveOut(id, repo, failed(others.problem ?? 'git ls-files failed'));
    for (const rel of others.stdout.split('\0').filter(Boolean)) {
      const path = resolve(repo, rel);
      if (!this.passedOver(id, { roots: [] }, path)) this.leaveOut(id, path, UNTRACKED);
    }
  }
}

/** The mode git gives a link. */
const LINK_MODE = '120000';
const SUBMODULE_MODE = '160000';
/** The rows of git ls-files -s -z: mode, id, stage, a tab and the path. */
const gitRows = (out: string): { mode: string; path: string }[] =>
  out.split('\0').filter(Boolean).map((row) => ({ mode: row.slice(0, row.indexOf(' ')), path: row.slice(row.indexOf('\t') + 1) }));

class OutOfTime extends Error {}

/** Runs one search to its end, one command after the other. */
function finish(steps: Steps): void {
  for (let at = steps.next(); !at.done;) at = steps.next(at.value ? run(at.value.command, at.value.args) : NOTHING);
}
const NOTHING: Ran = { status: 0, stdout: '', problem: null };

const defaultMatch: SweepMatch = ({ text, value }) => (text.includes(value) ? 'live' : null);

const specsOf = (places: SweepPlaces, wanted: (p: LivePlace) => boolean = () => true): Map<string, Spec> => new Map(LIVE_PLACES.filter(wanted).map((p) => [p.id, p.read(places)]));

/** Searches every live place for the old values. Reads only. `pending` is for the caller, who knows which stores wait. */
export function sweepOldValues(places: SweepPlaces, o: { values: readonly string[]; matches?: SweepMatch }): SweepResult {
  const values = [...new Set(o.values)].filter(Boolean);
  // A caller that names no vault did not ask for one.
  const search = new Search(specsOf(places, (p) => p.id !== 'vault' || !!places.vault), values, o.matches ?? defaultMatch);
  if (values.length) for (const [id, spec] of search.specs) finish(search.place(id, spec));
  return search.result();
}

/** A command that is killed when the time is up. What it had printed by then is kept, up to the last whole name. */
function runUntil(step: NonNullable<Step>, endsAt: number): Promise<Ran> {
  return new Promise((done) => {
    const child = spawn(step.command, step.args, { env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let said = '';
    let late = false;
    const timer = setTimeout(() => { late = true; child.kill('SIGKILL'); }, Math.max(0, endsAt - Date.now()));
    child.stdout.on('data', (b: Buffer) => { out.push(b); });
    child.stderr.on('data', (b: Buffer) => { said += b.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); done({ status: null, stdout: '', problem: e.message }); });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      if (late) done({ status: null, stdout: stdout.slice(0, stdout.lastIndexOf('\0') + 1), problem: null, late });
      else done({ status, stdout, problem: signal ? `stopped by ${signal}` : complaint(said) });
    });
  });
}

async function finishBy(steps: Steps, endsAt: number): Promise<void> {
  let late = false;
  for (let at = steps.next(); !at.done;) {
    // Thrown inside the search, so an open database is closed.
    if (late || Date.now() > endsAt) steps.throw(new OutOfTime());
    const ran = at.value ? await runUntil(at.value, endsAt) : NOTHING;
    late = !!ran.late;
    at = steps.next(ran);
  }
  // A search that ends on what a stopped command had found is still a search that ran out.
  if (late) throw new OutOfTime();
}

/** How long one place may take. A cold disk needs most of it for the hive. */
const PLACE_LIMIT_MS = 50_000;
interface OldValueFinds extends SweepResult { uncounted: string[] }

/** The same search over the same places, side by side, with the lines, and with a time limit for each place: one that runs
 *  out is reported as not searched. */
export async function searchOldValues(places: SweepPlaces, o: { values: readonly string[]; limitMs?: number }): Promise<OldValueFinds> {
  const values = [...new Set(o.values)].filter(Boolean);
  const search = new Search(specsOf(places), values, defaultMatch, true);
  const limitMs = o.limitMs ?? PLACE_LIMIT_MS;
  const endsAt = Date.now() + limitMs;
  const one = async (id: string, path: string, live: Steps, history: Steps): Promise<void> => {
    try { await finishBy(live, endsAt); } catch (e) {
      search.leaveOut(id, path, failed(e instanceof OutOfTime ? `stopped after ${limitMs / MS_PER_S} s` : e instanceof Error ? e.message : String(e)));
      return;
    }
    // The count of history is no part of the answer: without it the place was still searched.
    try { await finishBy(history, endsAt); } catch { /* it stays in `uncounted` */ }
  };
  if (values.length) {
    await Promise.all([...search.specs].map(([id, spec]) => one(id, spec.roots[0] ?? id, search.place(id, spec), search.history(id, spec))));
  }
  return { ...search.result(), uncounted: [...search.uncounted] };
}
const MS_PER_S = 1000;
