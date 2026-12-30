import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { disableFsmonitor } from './gitNoFsmonitor';

// One search for a value that was replaced everywhere it is live: an old setting name, a moved path, an id. LIVE_PLACES is
// the one list of where Camp keeps live state. Each place says where it is, how it is read and which parts are history.
// The search takes any values and a match rule; it knows nothing about what they name.

export interface SweepPlaces { harnessHome: string; home: string; userData: string; scratchRoot: string; campRepo: string }
/** Where a value was found: a whole string, a line of text, a file or folder name, a link's target, a database cell. */
export interface SweepHit { text: string; value: string; kind: 'string' | 'text' | 'name' | 'link' }
/** 'live' is a use that should have changed, 'prose' a mention that may stay, null no hit. */
export type SweepMatch = (hit: SweepHit) => 'live' | 'prose' | null;
export interface SweepItem { place: string; path: string; count?: number }
export interface SweepResult { history: SweepItem[]; pending: SweepItem[]; missed: SweepItem[]; unsearched: (SweepItem & { why: string })[] }

interface Tables { file: string; where?: string; history: (table: string, column: string, key: string | null) => boolean }
interface Spec {
  /** Files and folders searched, folders in full. */
  roots: string[];
  /** Folders at the top of `base` that are never opened, as history: transcripts and backups are large and never edited. */
  skip?: string[];
  /** Folders in `skip` whose own subfolders are named by live values. */
  named?: string[];
  /** Folders at the top of `base` that have a place of their own. */
  elsewhere?: string[];
  /** Files whose every mention is history, tested on the path below `base`. */
  history?: RegExp;
  base?: string;
  /** Only files that match are live; the rest are notes and mail, which are history. */
  liveOnly?: RegExp;
  databases?: Tables[];
  /** Tracked files of these git repositories, by git grep; a mention in one is always reported. */
  repos?: string[];
}
export interface LivePlace { id: string; moves: boolean; read: (p: SweepPlaces) => Spec }

const HIVE_HISTORY = new RegExp([
  '\\.jsonl(\\.\\d+)?$', '^board\\.md$', '^renderer\\.log', '\\.bak', '\\.before-', 'backup$', '(^|/)\\.(done|sent)/',
  '^(research|reviews|vault-inbox|tasks-archive)[/.]', '^agent-(renames|identities)\\.json$', '^agent-rename-(queue|journal)/'
].join('|'));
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
const never = (): boolean => false;

/** The files directly in userData; its folders are browser caches, apart from the themes, which have their own place. */
const userFiles = (p: SweepPlaces): string[] => list(p.userData).filter((n) => /\.json$/.test(n)).map((n) => join(p.userData, n));

/** Camp's own repository and the one of every folder an agent works in, once each. */
function repositories(p: SweepPlaces): string[] {
  let cwds: string[] = [];
  try {
    const v = JSON.parse(readFileSync(join(hive(p), 'registry.json'), 'utf8')) as { agents?: Record<string, { cwd?: unknown }> };
    cwds = Object.values(v.agents ?? {}).flatMap((a) => (typeof a?.cwd === 'string' ? [a.cwd] : []));
  } catch { /* the hive place reports an unreadable file */ }
  const seen = new Map<string, string>();
  for (const dir of [p.campRepo, ...cwds]) {
    if (!dir || !existsSync(dir)) continue;
    const r = git(dir, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir');
    const [top, common] = r.stdout.trim().split('\n');
    if (r.status === 0 && top && common && !seen.has(common)) seen.set(common, top);
  }
  return [...seen.values()];
}

export const LIVE_PLACES: readonly LivePlace[] = [
  { id: 'repo', moves: false, read: (p) => ({ roots: [], repos: repositories(p) }) },
  { id: 'hive', moves: true, read: (p) => ({ roots: [hive(p)], base: hive(p), skip: under(hive(p), HIVE_SKIP), elsewhere: [join(hive(p), 'agents')], history: HIVE_HISTORY }) },
  { id: 'roster', moves: true, read: (p) => ({ roots: [join(p.harnessHome, 'roster.json')] }) },
  { id: 'config', moves: true, read: (p) => ({ roots: userFiles(p) }) },
  { id: 'agent-folders', moves: true, read: (p) => ({ roots: [join(hive(p), 'agents')], base: join(hive(p), 'agents'), liveOnly: AGENT_CONFIG }) },
  { id: 'scratch', moves: true, read: (p) => ({ roots: [p.scratchRoot] }) },
  { id: 'claude', moves: true, read: (p) => ({ roots: [join(p.home, '.claude'), join(p.home, '.claude.json')], base: join(p.home, '.claude'),
    skip: under(join(p.home, '.claude'), CLAUDE_SKIP), named: under(join(p.home, '.claude'), ['projects']), history: /\.jsonl$|backup/ }) },
  { id: 'codex', moves: true, read: (p) => ({ roots: [join(p.home, '.codex')], base: join(p.home, '.codex'),
    skip: under(join(p.home, '.codex'), CODEX_SKIP), named: under(join(p.home, '.codex'), ['sessions', 'archived_sessions']), history: /\.(jsonl|log)$/ }) },
  { id: 'theme-packs', moves: false, read: (p) => ({ roots: [join(p.userData, 'themes')] }) },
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

/** Folders left out of every place: git's own (branches and commits are history) and what a tool rebuilds. */
export const SKIPPED_FOLDERS = ['.git', 'node_modules', 'Library'];
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
/** grep and git grep: 0 found, 1 nothing found, 2 or more a problem. */
const GREP_NONE = 1;
/** How deep names are read inside a skipped folder: sessions/<app>/<hash>/<owner> is the deepest named one. */
const NAME_DEPTH = 4;

function run(command: string, args: string[]): { status: number | null; stdout: string; problem: string | null } {
  const env = { ...process.env, LC_ALL: 'C' } as NodeJS.ProcessEnv;
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  disableFsmonitor(env);
  const r = spawnSync(command, args, { encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES, env });
  // A file that went away during the read is not a problem: it holds nothing any more.
  const said = (r.stderr ?? '').split('\n').filter((l) => l.trim() && !/No such file or directory/.test(l));
  return { status: r.status, stdout: r.stdout ?? '', problem: r.error?.message ?? said[0] ?? null };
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

class Search {
  readonly out: SweepResult = { history: [], pending: [], missed: [], unsearched: [] };
  constructor(private readonly values: readonly string[], private readonly matches: SweepMatch) {}

  private put(place: string, path: string, reading: 'live' | 'prose' | null, count?: number): void {
    if (!reading) return;
    this.out[reading === 'live' ? 'missed' : 'history'].push({ place, path, ...(count ? { count } : {}) });
  }

  private skipped(place: string, path: string, why: string): void { this.out.unsearched.push({ place, path, why }); }

  place(id: string, spec: Spec): void {
    const roots = spec.roots.filter((r) => existsSync(r) || this.gone(id, r));
    for (const s of spec.skip ?? []) if (existsSync(s)) this.skipped(id, s, 'history, not read');
    if (roots.length) { this.files(id, roots, spec); this.names(id, roots, spec); }
    for (const d of spec.databases ?? []) if (existsSync(d.file) || this.gone(id, d.file)) this.database(id, d);
    for (const repo of spec.repos ?? []) this.repo(id, repo);
    if (!spec.roots.length && !spec.databases?.length && !spec.repos?.length) this.skipped(id, id, 'nothing there');
  }

  private gone(id: string, path: string): false { this.skipped(id, path, 'not there'); return false; }

  private isHistory(spec: Spec, file: string): boolean {
    const rel = relative(spec.base ?? '/', file);
    return !!spec.history?.test(rel) || (!!spec.liveOnly && !spec.liveOnly.test(rel));
  }

  private files(id: string, roots: string[], spec: Spec): void {
    // grep leaves folders out by name at any depth, so the skipped ones are left out of what it is given instead.
    const out = new Set([...(spec.skip ?? []), ...(spec.elsewhere ?? [])]);
    const tops = roots.flatMap((r) => (out.size && spec.base === r ? list(r).filter((n) => !SKIPPED_FOLDERS.includes(n)).map((n) => join(r, n)).filter((f) => !out.has(f)) : [r]));
    if (!tops.length) return;
    const r = run('grep', ['-rlIZF', '--devices=skip', ...SKIPPED_FOLDERS.map((n) => `--exclude-dir=${n}`), ...each('-e', this.values), '--', ...tops]);
    if (r.problem) this.skipped(id, roots[0], r.problem);
    for (const file of r.stdout.split('\0').filter(Boolean)) {
      if (this.isHistory(spec, file)) { this.put(id, file, 'prose'); continue; }
      let text: string;
      try { text = readFileSync(file, 'utf8'); } catch (e) { if (existsSync(file)) this.skipped(id, file, String(e)); continue; }
      this.put(id, file, readContent(text, this.values, this.matches));
    }
  }

  /** Names and link targets, which no text search sees. */
  private names(id: string, roots: string[], spec: Spec): void {
    const deep = [...(spec.elsewhere ?? []).map(globSafe), ...(spec.skip ?? []).map((s) => globSafe(s) + '/*'.repeat(NAME_DEPTH))].flatMap((path) => ['-o', '-path', path]);
    const wanted = this.values.flatMap((v) => ['-o', '-name', `*${globSafe(v)}*`, '-o', '-lname', `*${globSafe(v)}*`]).slice(1);
    const prune = ['(', ...SKIPPED_FOLDERS.flatMap((n) => ['-o', '-name', n]).slice(1), ...deep, ')', '-prune', '-o'];
    // -H: a root that is a link is entered, as grep does; links found below it are not followed.
    const r = run('find', ['-H', ...roots, ...prune, '(', ...wanted, ')', '-print0']);
    if (r.problem) this.skipped(id, roots[0], r.problem);
    for (const path of r.stdout.split('\0').filter(Boolean)) {
      let target: string | null = null;
      try { target = readlinkSync(path); } catch { /* not a link */ }
      const below = (s: string): boolean => path !== s && !relative(s, path).startsWith('..');
      const readings = [readString(basename(path), 'name', this.values, this.matches), target ? readString(target, 'link', this.values, this.matches) : null];
      const reading = readings.includes('live') ? 'live' : readings.includes('prose') ? 'prose' : null;
      const old = (spec.skip ?? []).some(below) ? !((spec.named ?? []).some(below) && isFolder(path)) : !target && dirname(path) !== spec.base && this.isHistory(spec, path);
      this.put(id, path, reading && old ? 'prose' : reading);
    }
  }

  private database(id: string, d: Tables): void {
    let db: InstanceType<typeof Database> | null = null;
    try {
      db = new Database(d.file, { readonly: true, fileMustExist: true });
      const tables = (db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string; sql: string | null }[])
        .filter((t) => (d.where ? t.name === d.where : !/^CREATE VIRTUAL/i.test(t.sql ?? '')));
      const q = (name: string): string => `"${name.replaceAll('"', '""')}"`;
      for (const t of tables) {
        const columns = (db.prepare(`PRAGMA table_info(${q(t.name)})`).all() as { name: string; type: string }[]).filter((c) => /TEXT|CHAR|JSON|^$/i.test(c.type));
        // A table of key and value columns is read by key: the key says what the value is.
        const keyed = columns.some((c) => c.name === 'key') && columns.some((c) => c.name === 'string_value');
        for (const c of keyed ? columns.filter((x) => x.name !== 'key') : columns) {
          const counts = new Map<string, number>();
          const rows = db.prepare(`SELECT ${keyed ? 'key' : 'NULL'} AS k, ${q(c.name)} AS v FROM ${q(t.name)} WHERE ${this.values.map(() => `instr(${q(c.name)}, ?) > 0`).join(' OR ')}`)
            .all(...this.values) as { k: string | null; v: unknown }[];
          for (const row of rows) {
            const reading = readContent(String(row.v), this.values, this.matches);
            if (!reading) continue;
            const name = `${reading === 'live' && !d.history(t.name, c.name, row.k) ? 'live' : 'prose'} ${row.k ?? c.name}`;
            counts.set(name, (counts.get(name) ?? 0) + 1);
          }
          for (const [name, n] of counts) {
            const at = name.indexOf(' ');
            this.put(id, `${d.file}#${t.name}.${name.slice(at + 1)}`, name.slice(0, at) as 'live' | 'prose', n);
          }
        }
      }
    } catch (e) {
      this.skipped(id, d.file, e instanceof Error ? e.message : String(e));
    } finally { db?.close(); }
  }

  private repo(id: string, repo: string): void {
    const r = git(repo, 'grep', '-lzIF', '--full-name', ...each('-e', this.values), '--', ':/');
    if (r.status !== 0 && r.status !== GREP_NONE) { this.skipped(id, repo, r.problem ?? 'git grep failed'); return; }
    for (const rel of r.stdout.split('\0').filter(Boolean)) {
      const file = isAbsolute(rel) ? rel : join(repo, rel);
      let text: string;
      try { text = readFileSync(file, 'utf8'); } catch { continue; } // deleted in the working tree
      this.put(id, file, readString(text, 'text', this.values, this.matches) && 'live');
    }
  }
}

/** Searches every live place for the old values. Reads only. `pending` is for the caller, who knows which stores wait. */
export function sweepOldValues(places: SweepPlaces, o: { values: readonly string[]; matches?: SweepMatch }): SweepResult {
  const values = [...new Set(o.values)].filter(Boolean);
  const search = new Search(values, o.matches ?? (({ text, value }) => (text.includes(value) ? 'live' : null)));
  if (values.length) for (const place of LIVE_PLACES) search.place(place.id, place.read(places));
  return search.out;
}
