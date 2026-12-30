import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, type Dirent } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { readRenameRecord, RENAMES_FILE } from './agentRenames';
import { hiveRootOf, IDENTITIES_FILE, idRoots, saveJournal, type Journal, type Move, type RenamePlaces } from './agentRenameFiles';
import { applyEdits, dashedPath, dropTemp, escapeRegExp, idEdits, inverseEdits, mayEnter, readText, replaceFile, sha256, type Edit, type IdRule, type JsonPath, type Swap } from './agentRenameRules';
import { LIVE_PLACES } from './oldValueSweep';
import { disableFsmonitor } from './gitNoFsmonitor';

// One step per store that holds an agent's id. Every step can run again: it changes what still names the id it moves from
// and finds nothing the second time. Undo is the same steps with the ids swapped.

export interface StepContext {
  places: RenamePlaces;
  j: Journal;
  journalFile: string;
  undo: boolean;
  /** Counts what a step would change and writes nothing. */
  dry: boolean;
  /** The id rule, the names and the character in the direction of this run. */
  rule: IdRule; name: Swap; character: Swap | null;
}
/** A 'must' step that fails undoes the rename; a 'side' step is kept and tried again at the next start. */
export interface Step { name: string; kind: 'must' | 'side'; place: string; run: (c: StepContext) => number }

/** Hive files a step of their own handles, or that belong to the rename. */
const OWN_STEP = new Set(['registry.json', 'tasks.json', 'fleet.json', RENAMES_FILE, IDENTITIES_FILE]);
const SQL_WAIT_MS = 1000;

const present = (p: string): boolean => { try { lstatSync(p); return true; } catch { return false; } };
const names = (dir: string): string[] => { try { return readdirSync(dir).sort(); } catch { return []; } };
const jsonFiles = (dir: string): string[] => names(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.'));

/** Every folder a rename moves, in step order. Only folders that exist are planned. */
export function planMoves(p: RenamePlaces, oldId: string, newId: string): Move[] {
  if (oldId === newId) return [];
  const moves: Move[] = [];
  const add = (step: string, place: string, parent: string, from = oldId, to = newId): void => {
    if (present(join(parent, from))) moves.push({ step, place, from: join(parent, from), to: join(parent, to) });
  };
  add('agent folder', 'agent-folders', join(hiveRootOf(p), 'agents'));
  add('scratch folder', 'scratch', p.scratchRoot);
  add('jail folder', 'scratch', join(p.scratchRoot, '.jail-net'));
  for (const kind of ['sessions', 'archived_sessions']) {
    const root = join(p.home, '.codex', kind, 'munder-difflin');
    for (const hash of names(root)) add('codex sessions', 'codex', join(root, hash));
  }
  const projects = join(p.home, '.claude', 'projects');
  const prefixes = [...new Set(idRoots(p).map(dashedPath))];
  for (const name of names(projects)) {
    for (const prefix of prefixes) {
      const was = `${prefix}-${dashedPath(oldId)}`;
      if (name === was || name.startsWith(`${was}-`)) { add('claude transcripts', 'claude', projects, name, `${prefix}-${dashedPath(newId)}${name.slice(was.length)}`); break; }
    }
  }
  add('memory staging', 'palace', join(p.harnessHome, 'palace-stage'));
  return moves;
}

/** The folder rename of one step. Each move reads the disk: only the source, rename; only the target, already done. */
function moveFolders(step: string): Step['run'] {
  return (c) => {
    const moves = c.j.moves.filter((m) => m.step === step);
    if (c.dry) return moves.length;
    for (const m of moves) {
      const [from, to] = c.undo ? [m.to, m.from] : [m.from, m.to];
      if (present(from) && present(to)) throw new Error(`both ${from} and ${to} exist`);
      if (present(from)) renameSync(from, to);
      else if (!present(to)) throw new Error(`${from} is gone`);
    }
    return moves.length;
  };
}

/** Where the moved folder of a step is now. Undo has moved it back by the time its links and worktrees are repaired. */
const movedTo = (c: StepContext, ...steps: string[]): string[] =>
  c.j.moves.filter((m) => steps.includes(m.step)).map((m) => (c.undo || c.dry ? m.from : m.to));

/** Every entry below a folder. A .git folder is reported and not entered. A folder Camp may not enter is passed over: it
 *  moves with its parent, and the sweep lists it as not searched. */
function walk(dir: string, visit: (path: string, entry: Dirent) => void): void {
  if (!mayEnter(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    visit(path, e);
    if (e.isDirectory() && e.name !== '.git') walk(path, visit);
  }
}

/** Rewrites one file. A must step first records in the journal the strings it replaces, so undo gives the file its first bytes. */
function change(c: StepContext, file: string, edits: (text: string) => Edit[], side = false): number {
  const text = readText(file);
  if (text === null) return 0;
  if (!c.dry) dropTemp(file);
  const kept = side ? undefined : c.j.files[file];
  if (c.undo && kept) {
    const now = sha256(text);
    if (now === kept.before) return 0;
    if (now === kept.after) { replaceFile(file, applyEdits(text, kept.inverse)); return kept.inverse.length; }
    // Camp went on running while the undo was stuck and wrote this file: swap the ids back in what it holds now.
  }
  const list = edits(text);
  if (!list.length || c.dry) return list.length;
  const next = applyEdits(text, list);
  if (!side && !c.undo) {
    c.j.files[file] = { before: sha256(text), after: sha256(next), inverse: inverseEdits(list) };
    saveJournal(c.journalFile, c.j);
  }
  replaceFile(file, next, text);
  return list.length;
}

/** The id rule over a JSON file, plus the places that hold the agent's name and character. */
function changeJson(c: StepContext, file: string, set: (value: any) => { path: JsonPath; to: string }[] = () => [], o: { config?: boolean; side?: boolean } = {}): number {
  return change(c, file, (text) => {
    const { from, to } = c.rule.swap;
    if (!text.includes(from) && !text.includes(dashedPath(from))) return [];
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new Error(`${file} names the agent and is not valid JSON`); }
    if (from !== to) refuseBothKeys(value, from, to, file);
    return idEdits(text, c.rule, { config: o.config, set: set(value) });
  }, o.side);
}

function refuseBothKeys(value: unknown, from: string, to: string, file: string): void {
  if (!value || typeof value !== 'object') return;
  if (!Array.isArray(value) && Object.hasOwn(value, from) && Object.hasOwn(value, to)) throw new Error(`${file} has an entry for both ${from} and ${to}`);
  for (const x of Object.values(value)) refuseBothKeys(x, from, to, file);
}

const registryStep: Step['run'] = (c) => changeJson(c, join(hiveRootOf(c.places), 'registry.json'), () => [{ path: ['agents', c.rule.swap.from, 'name'], to: c.name.to }]);
const fleetStep: Step['run'] = (c) => changeJson(c, join(hiveRootOf(c.places), 'fleet.json'), (v) => rowsNamed(v, ['agents'], c), { side: true });

/** The name and character places of the agent's own rows in lists of agents. */
function rowsNamed(v: any, lists: readonly string[], c: StepContext): { path: JsonPath; to: string }[] {
  return lists.flatMap((list) => (Array.isArray(v?.[list]) ? (v[list] as { id?: unknown }[]) : []).flatMap((row, i) => (row?.id !== c.rule.swap.from ? [] : [
    { path: [list, i, 'name'], to: c.name.to },
    ...(c.character ? [{ path: [list, i, 'character'], to: c.character.to }] : [])
  ])));
}

function identitiesStep(c: StepContext): number {
  const id = c.rule.swap.from;
  return changeJson(c, join(hiveRootOf(c.places), IDENTITIES_FILE), () => [['registry', id], ['roster', id], ['registry', id, 'next'], ['roster', id, 'next']].flatMap((at) => [
    { path: [...at, 'name'], to: c.name.to },
    ...(c.character ? [{ path: [...at, 'character'], to: c.character.to }] : [])
  ]));
}

const agentFolder = (c: StepContext): string => join(hiveRootOf(c.places), 'agents', c.dry ? c.j.oldId : c.j.newId);

function agentConfigStep(c: StepContext): number {
  const dir = agentFolder(c);
  const quoted = new RegExp(`(?<=["'])${escapeRegExp(c.rule.swap.from)}(?=["'])`, 'g');
  return ['settings.json', 'mcp.json', 'cursor.json'].reduce((n, f) => n + changeJson(c, join(dir, f), undefined, { config: true }), 0)
    + change(c, join(dir, '.codex', 'config.toml'), (text) => [...c.rule.text(text), ...[...text.matchAll(quoted)].map((m) => ({ at: m.index, was: m[0], now: c.rule.swap.to }))]);
}

/** The first line gets the new name and id; below it only paths change, since the rest is what the agent wrote. */
function headingAndPaths(c: StepContext, text: string): Edit[] {
  const line = text.split('\n', 1)[0];
  const inLine = (word: string, now: string): Edit[] =>
    (word && word !== now ? [...line.matchAll(new RegExp(`(?<![\\w-])${escapeRegExp(word)}(?![\\w]|-\\w)`, 'g'))].map((m) => ({ at: m.index, was: m[0], now })) : []);
  const ids = inLine(c.rule.swap.from, c.rule.swap.to);
  const apart = (e: Edit): boolean => ids.every((x) => e.at + e.was.length <= x.at || x.at + x.was.length <= e.at);
  return [...ids, ...inLine(c.name.from, c.name.to).filter(apart), ...c.rule.text(text).filter((e) => e.at >= line.length)];
}
const agentTextStep = (c: StepContext): number => ['identity.md', 'memory.md', 'memory-archive.md']
  .reduce((n, f) => n + change(c, join(agentFolder(c), f), (text) => headingAndPaths(c, text)), 0);

function hiveFilesStep(c: StepContext): number {
  const root = hiveRootOf(c.places);
  return jsonFiles(root).filter((n) => !OWN_STEP.has(n)).reduce((n, f) => n + changeJson(c, join(root, f)), 0);
}

function linksStep(c: StepContext): number {
  let n = 0;
  for (const dir of movedTo(c, 'agent folder', 'scratch folder', 'jail folder', 'codex sessions')) {
    walk(dir, (path, e) => {
      if (!e.isSymbolicLink()) return;
      const target = readlinkSync(path);
      const next = c.rule.value(target, true);
      const reaches = (t: string): boolean => existsSync(resolve(dirname(path), t));
      if (next === target || (!c.dry && reaches(target) && !reaches(next))) return;
      n++;
      if (c.dry) return;
      const temp = `${path}.rename-tmp`;
      rmSync(temp, { force: true });
      symlinkSync(next, temp);
      renameSync(temp, path);
    });
  }
  return n;
}

function git(cwd: string, ...args: string[]): void {
  const env = { ...process.env } as NodeJS.ProcessEnv;
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  disableFsmonitor(env);
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${(r.error?.message ?? r.stderr ?? '').trim()}`);
}

/** Git keeps absolute paths both ways between a worktree and its repository, and from a submodule's git folder to its files. */
function worktreesStep(c: StepContext): number {
  const repair = new Set<string>();
  let n = 0;
  const paths = (file: string): void => {
    const text = readText(file);
    const edits = text === null ? [] : c.rule.text(text);
    if (text !== null && edits.length && !c.dry) replaceFile(file, applyEdits(text, edits));
    n += edits.length;
  };
  for (const dir of movedTo(c, 'agent folder', 'scratch folder')) {
    walk(dir, (path, e) => {
      if (e.name !== '.git') return;
      const at = dirname(path);
      if (e.isDirectory()) {
        const linked = names(join(path, 'worktrees'));
        for (const w of linked) paths(join(path, 'worktrees', w, 'gitdir'));
        if (linked.length) repair.add(at);
        return;
      }
      if (!e.isFile()) return;
      paths(path);
      const gitdir = /^gitdir: (.+)$/m.exec(readFileSync(path, 'utf8'))?.[1];
      const folder = gitdir ? resolve(at, gitdir) : null;
      if (!folder || !existsSync(folder)) return; // its repository is gone already
      paths(join(folder, 'config'));
      if (!existsSync(join(folder, 'gitdir'))) return;
      paths(join(folder, 'gitdir'));
      repair.add(at);
    });
  }
  if (c.dry) return repair.size;
  for (const at of repair) { git(at, 'worktree', 'repair'); git(at, 'rev-parse', '--git-dir'); }
  return n;
}

/** Changes cells of one table in one transaction. A missing file or table is nothing to do; a locked one throws. */
function changeCells(c: StepContext, file: string, table: string, columns: readonly string[], next: (value: string, column: string) => string, where = '1'): number {
  if (!existsSync(file)) return 0;
  const db = new Database(file, { fileMustExist: true, readonly: c.dry, timeout: SQL_WAIT_MS });
  try {
    const has = (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((x) => x.name);
    const wanted = columns.filter((x) => has.includes(x));
    const { from } = c.rule.swap;
    const work = (): number => {
      const changed = new Set<unknown>();
      for (const column of wanted) {
        const rows = db.prepare(`SELECT rowid AS r, "${column}" AS v FROM "${table}" WHERE ${where} AND instr("${column}", ?) > 0`).all(from) as { r: unknown; v: string }[];
        for (const row of rows) {
          const now = next(row.v, column);
          if (now === row.v) continue;
          changed.add(row.r);
          if (!c.dry) db.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE rowid = ?`).run(now, row.r);
        }
      }
      return changed.size;
    };
    return c.dry ? work() : db.transaction(work)();
  } finally { db.close(); }
}

const byRule = (c: StepContext) => (v: string): string => c.rule.value(v);
const agentCodex = (c: StepContext): string => join(agentFolder(c), '.codex');
const threadFiles = (c: StepContext): string[] => names(agentCodex(c)).filter((n) => /^state_\d+\.sqlite$/.test(n)).map((n) => join(agentCodex(c), n));

/** ~/.claude.json holds a login. Only its folder names change; its contents are never logged or kept. */
function folderTrustStep(c: StepContext): number {
  return change(c, join(c.places.home, '.claude.json'), (text) => {
    const projects = (JSON.parse(text) as { projects?: Record<string, unknown> }).projects ?? {};
    return idEdits(text, c.rule, { only: (s) => s.key && s.path.length === 2 && s.path[0] === 'projects' && !Object.hasOwn(projects, c.rule.value(s.value)) });
  }, true);
}

/** The rename record. Undo gives each entry the value it had, whatever other agents were renamed in between. */
function recordStep(c: StepContext): number {
  const { j } = c;
  if (c.dry || j.oldId === j.newId) return 0;
  const root = hiveRootOf(c.places);
  const record = readRenameRecord(root);
  if (c.undo) {
    for (const [id, was] of Object.entries(j.record)) { if (was === null) delete record.ids[id]; else record.ids[id] = was; }
    record.renames = record.renames.filter((r) => r.request !== j.request);
    if (!existsSync(join(root, RENAMES_FILE))) return 0;
  } else {
    if (record.renames.some((r) => r.request === j.request)) return 0;
    const touched = [j.oldId, j.newId, ...Object.keys(record.ids).filter((id) => record.ids[id] === j.oldId)];
    j.record = Object.fromEntries(touched.map((id) => [id, record.ids[id] ?? null]));
    saveJournal(c.journalFile, j);
    for (const id of touched) record.ids[id] = j.newId;
    delete record.ids[j.newId];
    record.renames.push({ request: j.request, from: j.oldId, to: j.newId, name: j.name.to, at: new Date().toISOString() });
  }
  replaceFile(join(root, RENAMES_FILE), JSON.stringify(record, null, 2) + '\n');
  return 1;
}

const must = (name: string, place: string, run: Step['run'] = moveFolders(name)): Step => ({ name, kind: 'must', place, run });
const side = (name: string, place: string, run: Step['run']): Step => ({ name, kind: 'side', place, run });

const FOLDER_STEPS = [
  must('agent folder', 'agent-folders'), must('scratch folder', 'scratch'), must('jail folder', 'scratch'),
  must('codex sessions', 'codex'), must('claude transcripts', 'claude'), must('memory staging', 'palace')
];
const REPAIR_STEPS = [must('links', 'agent-folders', linksStep), must('worktrees', 'scratch', worktreesStep)];
const RECORD_STEPS = [
  must('agent config', 'agent-folders', agentConfigStep),
  must('agent text', 'agent-folders', agentTextStep),
  must('hive files', 'hive', hiveFilesStep),
  must('cards', 'hive', (c) => changeJson(c, join(hiveRootOf(c.places), 'tasks.json'))),
  must('config', 'config', (c) => changeJson(c, join(c.places.userData, 'config.json'))),
  must('roster', 'roster', (c) => changeJson(c, join(c.places.harnessHome, 'roster.json'), (v) => rowsNamed(v, ['agents', 'archived', 'restorable'], c))),
  // The registry makes the new id real, so it is the last store. What follows is the rename's own bookkeeping.
  must('registry', 'hive', registryStep),
  must('identities', 'hive', identitiesStep),
  must('record', 'hive', recordStep)
];

export const MUST_STEPS: readonly Step[] = [...FOLDER_STEPS, ...REPAIR_STEPS, ...RECORD_STEPS];
/** The way back: records first, then the folders, then the links and worktrees, which need the folders in place. */
export const UNDO_STEPS: readonly Step[] = [...[...RECORD_STEPS].reverse(), ...[...FOLDER_STEPS].reverse(), ...REPAIR_STEPS];

export interface SideStep extends Step { files: (p: RenamePlaces, id: string) => string[] }
const chroma = (p: RenamePlaces): string => join(p.harnessHome, 'palace', 'chroma.sqlite3');
const hallways = (p: RenamePlaces): string => join(p.harnessHome, 'hallways.sqlite3');
const userJson = (p: RenamePlaces): string[] => jsonFiles(p.userData).filter((n) => n !== 'config.json').map((n) => join(p.userData, n));

export const SIDE_STEPS: readonly SideStep[] = [
  { ...side('codex threads', 'databases', (c) => threadFiles(c).reduce((n, f) => n + changeCells(c, f, 'threads', ['rollout_path', 'cwd'], byRule(c)), 0)),
    files: (p, id) => [join(hiveRootOf(p), 'agents', id, '.codex')] },
  { ...side('folder trust', 'claude', folderTrustStep), files: (p) => [join(p.home, '.claude.json')] },
  { ...side('prompt history', 'databases', (c) => changeCells(c, join(c.places.userData, 'harness.db'), 'command_history', ['agent_id', 'cwd'], byRule(c))),
    files: (p) => [join(p.userData, 'harness.db')] },
  { ...side('memory search', 'palace', (c) => changeCells(c, chroma(c.places), 'embedding_metadata', ['string_value'], byRule(c), "key IN ('wing', 'source_file')")),
    files: (p) => [chroma(p)] },
  { ...side('memory links', 'databases', (c) => changeCells(c, hallways(c.places), 'hallways', ['wing', 'record'],
    (v, column) => (column === 'record' ? applyEdits(v, idEdits(v, c.rule)) : c.rule.value(v)))), files: (p) => [hallways(p)] },
  { ...side('memory tunnels', 'databases', (c) => changeJson(c, join(c.places.harnessHome, 'tunnels.json'), undefined, { side: true })),
    files: (p) => [join(p.harnessHome, 'tunnels.json')] },
  { ...side('fleet', 'hive', fleetStep), files: (p) => [join(hiveRootOf(p), 'fleet.json')] },
  { ...side('app files', 'config', (c) => userJson(c.places).reduce((n, f) => n + changeJson(c, f, undefined, { side: true }), 0)), files: userJson }
];

// The search and the rename share one list of places: a place marked as moved that no step covers, or a step outside the
// list, stops here and not in a sweep after a live rename.
const covered = new Set([...MUST_STEPS, ...SIDE_STEPS].map((s) => s.place));
const moved = LIVE_PLACES.filter((p) => p.moves).map((p) => p.id);
if (covered.size !== moved.length || moved.some((id) => !covered.has(id))) {
  throw new Error(`rename steps cover ${[...covered].join(', ')}; the live places that move are ${moved.join(', ')}`);
}
