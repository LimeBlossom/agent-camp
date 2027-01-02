'use strict';
// A copied, trimmed hive with its own home folder, for the agent rename (docs/design/rename-agent-moves-everything.md).
// Nothing here reads the live hive. The shapes come from the live records of 2026-12-29.
//
// What the tests expect of the code:
//   agentRename.ts   requestAgentRename(places, { id, name, character? }) -> { ok, queued, newId?, error? }
//                    runQueuedRenames(places, { beforeStep?, afterStep? }) -> [{ oldId, newId, result, reason? }]
//                      result: 'renamed' | 'undone' | 'waiting' | 'dropped' | 'held'. A throw in beforeStep is that step failing;
//                      a throw in afterStep is the process stopping there and leaves the function.
//                      Both get { name, kind: 'must' | 'side', undo: boolean }. The first step is 'journal', the write of the run's own file.
//                    dryRunAgentRename(places, request) -> { ok, refusals, moves: [{ from, to, bytes }], stores: [{ place, rows }], idleScratch }
//                    renameHold(hiveRoot, id) -> reason or null, while a journal of either id is applying or undoing
//                    searchDueSweeps(places) -> results; storeSweepResult(places, result); runDueSweeps(places) does both
//   agentRenames.ts  currentAgentId(hiveRoot, id), currentAgentPath(hiveRoot, path)
//   oldValueSweep.ts LIVE_PLACES [{ id, moves }], sweepOldValues(places, { values, matches? }) -> { history, pending, missed, unsearched }
//   identityGuard.ts observeIdentities(places) puts an outside identity change back
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

// The bundled better-sqlite3 binary targets Electron, so the production SQL runs through Node's SQLite.
const originalLoad = Module._load;
class Database {
  constructor(file, options = {}) {
    if (options.fileMustExist && !fs.existsSync(file)) throw new Error('unable to open database file');
    const db = new DatabaseSync(file, { readOnly: options.readonly === true });
    db.pragma = (text) => db.prepare('PRAGMA ' + text).all();
    db.transaction = (fn) => (...args) => {
      db.exec('BEGIN IMMEDIATE');
      try { const out = fn(...args); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
    };
    return db;
  }
}
Module._load = function (request, ...args) {
  return request === 'better-sqlite3' ? Database : originalLoad.call(this, request, ...args);
};
let userDataNow = null;
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {
  Notification: class { show() {} static isSupported() { return false; } },
  app: { getPath: () => userDataNow, on() {}, isPackaged: false } // config.json sits in userData
} };

const loadTs = require('./load-ts.cjs');
const { makeTempDir } = require('./temp-dir.cjs');

// Unique per process: the living-session check may look at every process of the host.
const TAG = 't' + process.pid.toString(36);
const OLD = 'piplup-' + TAG + 'a';
const NEW = 'prinplup-' + TAG + 'a';
const THIRD = 'empoleon-' + TAG + 'a';
const OTHER = 'piplup-' + TAG + 'b';
const BOSS = 'god';
const SESSION = '8d84bc7a-e9b9-49f8-a46e-7ccea8f306e9';
const HASH = 'f776f7793822';

/** Loaded on first use, so a missing module fails each test by name and not the whole file. */
const lazy = (file) => new Proxy({}, { get: (_t, key) => loadTs(file)[key] });
const rename = lazy('src/main/agentRename.ts');
const renames = lazy('src/main/agentRenames.ts');
const sweep = lazy('src/main/oldValueSweep.ts');
const identity = lazy('src/main/identityGuard.ts');

const put = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
};
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const change = (file, fn) => { const v = json(file); fn(v); put(file, v); };
const dashed = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', '-c', 'protocol.file.allow=always', '-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, 'git ' + args.join(' ') + ': ' + r.stderr);
  return r.stdout.trim();
}

function db(file, statements) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new DatabaseSync(file);
  for (const [sql, ...rows] of statements) {
    if (!rows.length) d.exec(sql);
    for (const row of rows) d.prepare(sql).run(...row);
  }
  d.close();
}
function rows(file, sql) {
  const d = new DatabaseSync(file, { readOnly: true });
  try { return d.prepare(sql).all().map((r) => ({ ...r })); } finally { d.close(); }
}
/** Another program holding the write lock; returns the release. */
function lock(t, file) {
  const d = new DatabaseSync(file);
  d.exec('BEGIN IMMEDIATE');
  let open = true;
  const release = () => { if (open) { open = false; d.exec('ROLLBACK'); d.close(); } };
  t.after(release);
  return release;
}

function floor(t, { git: withGit = false } = {}) {
  const root = fs.realpathSync(makeTempDir(t, 'md-agent-rename-'));
  const home = path.join(root, 'home');
  const media = path.join(root, 'media');
  const harnessReal = path.join(media, 'HarnessAgents');
  fs.mkdirSync(home); fs.mkdirSync(harnessReal, { recursive: true });
  fs.symlinkSync(harnessReal, path.join(home, 'HarnessAgents'));
  const harnessHome = path.join(home, 'HarnessAgents');
  const hive = path.join(harnessHome, 'hive');
  const scratch = path.join(home, '.hive-scratch');
  fs.mkdirSync(scratch);
  const scratchLink = path.join(media, '.hive-scratch');
  fs.symlinkSync(scratch, scratchLink);
  const userData = path.join(home, '.config', 'munder-difflin');
  userDataNow = userData;
  const campRepo = path.join(root, 'repos', 'camp');
  const project = path.join(root, 'repos', 'GameDevAssets');
  for (const [repo, name] of [[campRepo, 'camp'], [project, 'assets']]) {
    put(path.join(repo, 'README.md'), name + '\n');
    git(repo, 'init', '-q'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'first');
  }
  const before = { HOME: process.env.HOME, MD_HIVE_SCRATCH_ROOT: process.env.MD_HIVE_SCRATCH_ROOT };
  process.env.HOME = home;
  process.env.MD_HIVE_SCRATCH_ROOT = scratchLink;
  t.after(() => Object.assign(process.env, before));

  const agent = (id) => path.join(hive, 'agents', id);
  const f = {
    t, root, home, harnessHome, harnessReal, hive, scratch, scratchLink, userData, campRepo, project, agent,
    places: { harnessHome, home, userData, scratchRoot: scratchLink, campRepo, vault: path.join(root, 'vault') },
    file: {
      registry: path.join(hive, 'registry.json'), roster: path.join(harnessHome, 'roster.json'), config: path.join(userData, 'config.json'),
      tasks: path.join(hive, 'tasks.json'), fleet: path.join(hive, 'fleet.json'), claude: path.join(home, '.claude.json'),
      harnessDb: path.join(userData, 'harness.db'), palace: path.join(harnessHome, 'palace', 'chroma.sqlite3'),
      hallways: path.join(harnessHome, 'hallways.sqlite3'), tunnels: path.join(harnessHome, 'tunnels.json'),
      renames: path.join(hive, 'agent-renames.json'), identities: path.join(hive, 'agent-identities.json'),
      log: path.join(hive, 'log.jsonl')
    },
    request: (id) => path.join(hive, 'agent-rename-queue', id + '.json'),
    journal: (id) => path.join(hive, 'agent-rename-journal', id + '.json')
  };

  const row = (id, name, extra = {}) => ({ id, name, provider: 'claude', cwd: project, role: 'Asset Librarian', capabilities: [], status: 'idle', archived: false, ...extra });
  put(f.file.registry, { godId: BOSS, agents: {
    [BOSS]: row(BOSS, 'Pichu', { cwd: harnessHome, role: 'orchestrator', isGod: true }),
    [OLD]: row(OLD, 'Piplup', { sessionId: SESSION, extraDirs: [path.join(scratchLink, OLD, 'art')] }),
    [OTHER]: row(OTHER, 'Piplup', { role: 'Chill Seekers Specialist', cwd: path.join(scratchLink, OTHER) })
  } });
  const seat = (id, name, character) => ({ id, name, character, accent: 'sky', cwd: project, ptyId: 'pty-' + id, provider: 'claude', archived: false, tier: 'medium' });
  put(f.file.roster, { version: 1, savedAt: 1, agents: [seat(BOSS, 'Pichu', 'pichu'), seat(OTHER, 'Piplup', 'piplup')], archived: [],
    restorable: [seat(OLD, 'Piplup', 'piplup')], queues: { [OLD]: [], [OTHER]: [] }, selectedId: OLD });
  put(f.file.config, { harnessHome, sandboxedAgents: [OTHER, OLD], agentSdkModels: { [OLD]: 'claude-sonnet-5-6' }, theme: 'pokemon' });
  put(f.file.fleet, { ts: 1, agents: [{ id: OLD, name: 'Piplup' }, { id: OTHER, name: 'Piplup' }] });
  put(f.file.tasks, { tasks: [
    { id: 'card-old', status: 'done', title: 'Sort textures', assignee: OLD, notes: 'Boss: ' + OLD + ' sorted them.', brief: 'Report by ' + OLD + '.',
      evidence: path.join(harnessHome, 'hive', 'agents', OLD, 'research', 'report.md'), handedOff: { by: OLD } },
    { id: 'card-other', status: 'doing', title: 'Seats', assignee: OTHER, notes: '' }
  ] });
  put(path.join(hive, 'stuck-escalation.json'), { [OLD]: { at: 1 }, [OTHER]: { at: 2 } });
  put(f.file.log, JSON.stringify({ ts: 1, kind: 'message', from: BOSS, to: OLD, delivered: [OLD] }) + '\n');
  put(path.join(hive, 'cost-ledger.jsonl'), JSON.stringify({ ts: 1, agent_id: OLD, session_id: SESSION, usd: 3, input: 10, output: 5 }) + '\n');
  put(path.join(hive, 'board.md'), 'The Librarian is ' + OLD + '.\n');
  for (const id of [BOSS, OLD, OTHER]) for (const box of ['inbox/.done', 'outbox']) fs.mkdirSync(path.join(agent(id), box), { recursive: true });
  for (const [id, name] of [[OLD, 'Piplup'], [OTHER, 'Piplup']]) {
    const dir = agent(id);
    put(path.join(dir, 'identity.md'), '# ' + name + ' (' + id + ')\n\nWorkspace: ' + dir + '\n');
    put(path.join(dir, 'memory.md'), '# Memory: ' + name + ' (' + id + ')\n\nBoss calls me ' + id + ' in old notes.\nScratch: ' + path.join(scratchLink, id, 'art') + '\n');
    put(path.join(dir, 'memory-archive.md'), '# Memory archive: ' + name + ' (' + id + ')\n\nold line\n');
    put(path.join(dir, 'settings.json'), { env: { AGENT_ID: id }, hooks: { Stop: [{ command: 'node ' + path.join(hive, 'bin', 'cth-hook.cjs') + ' ' + dir + '/hooks' }] } });
    put(path.join(dir, 'mcp.json'), { mcpServers: { camp: { command: 'node', env: { AGENT_DIR: dir } } } });
    put(path.join(dir, '.codex', 'config.toml'), 'model = "gpt"\nwritable_roots = ["' + dir + '/out", "' + path.join(scratch, id) + '"]\n');
    put(path.join(dir, 'research', 'report.md'), 'Written by ' + id + '.\n');
    for (const kind of ['sessions', 'archived_sessions']) {
      const at = path.join(home, '.codex', kind, 'munder-difflin', HASH, id);
      put(path.join(at, 'rollout.jsonl'), '{"cwd":"' + dir + '"}\n');
      fs.symlinkSync(at, path.join(dir, '.codex', kind));
    }
    db(path.join(dir, '.codex', 'state_5.sqlite'), [
      ['CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)'],
      ['INSERT INTO threads VALUES (?, ?)', ['thread-1', path.join(home, '.codex', 'sessions', 'munder-difflin', HASH, id, 'rollout.jsonl')]]
    ]);
    put(path.join(scratch, id, 'art', 'a.txt'), 'art of ' + id + '\n');
    put(path.join(scratch, '.jail-net', id, 'hosts'), '127.0.0.1 localhost\n');
    put(path.join(harnessHome, 'palace-stage', id, 'memory.md'), 'staged\n');
    for (const cwd of [dir, path.join(harnessReal, 'hive', 'agents', id), path.join(scratchLink, id)]) {
      put(path.join(home, '.claude', 'projects', dashed(cwd), SESSION + '.jsonl'), JSON.stringify({ cwd, text: id }) + '\n');
    }
  }
  put(f.file.claude, { oauthAccount: { token: 'secret-of-the-test' }, numStartups: 7, projects: {
    [agent(OLD)]: { hasTrustDialogAccepted: true }, [path.join(scratchLink, OLD)]: { hasTrustDialogAccepted: true },
    [agent(OTHER)]: { hasTrustDialogAccepted: true }, [project]: { hasTrustDialogAccepted: false }
  } });
  db(f.file.harnessDb, [
    ['CREATE TABLE command_history (id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, cwd TEXT, text TEXT NOT NULL, ts INTEGER NOT NULL)'],
    ['INSERT INTO command_history (agent_id, cwd, text, ts) VALUES (?, ?, ?, ?)', [OLD, project, 'ask ' + OLD, 1], [OTHER, project, 'hello', 2]]
  ]);
  db(f.file.palace, [
    ['CREATE TABLE embedding_metadata (id INTEGER, key TEXT NOT NULL, string_value TEXT, int_value INTEGER, float_value REAL, bool_value INTEGER, PRIMARY KEY (id, key))'],
    ['INSERT INTO embedding_metadata (id, key, string_value) VALUES (?, ?, ?)', ...[[1, OLD], [2, OTHER]].flatMap(([n, id]) => [
      [n, 'wing', id], [n, 'source_file', path.join(harnessHome, 'palace-stage', id, 'memory.md')], [n, 'chroma:document', 'Note by ' + id]])]
  ]);
  db(f.file.hallways, [
    ['CREATE TABLE hallways (id TEXT PRIMARY KEY, wing TEXT, record TEXT)'],
    ['INSERT INTO hallways VALUES (?, ?, ?)', ['h1', OLD, JSON.stringify({ id: 'h1', wing: OLD })], ['h2', OTHER, JSON.stringify({ id: 'h2', wing: OTHER })]]
  ]);
  put(f.file.tunnels, [{ id: 't1', source: { wing: OLD, room: 'entity:Lime' }, target: { wing: OTHER, room: 'entity:Lime' }, label: 'shared entity: Lime' }]);
  put(path.join(userData, 'agent-sdk-cost-totals.json'), { [OLD]: 1.5, [OTHER]: 2 });
  put(path.join(userData, 'themes', 'pokemon', 'theme.json'), { name: 'pokemon' });

  if (withGit) {
    const sub = path.join(root, 'repos', 'pack');
    put(path.join(sub, 'pack.txt'), 'pack\n');
    git(sub, 'init', '-q'); git(sub, 'add', '-A'); git(sub, 'commit', '-qm', 'pack');
    f.worktrees = [];
    for (const [name, base] of [['ChillSeekers-629', scratchLink], ['catalog-394', scratch]]) {
      const repo = path.join(root, 'repos', name.split('-')[0]);
      put(path.join(repo, 'a.txt'), 'a\n');
      git(repo, 'init', '-q');
      git(repo, 'submodule', '--quiet', 'add', sub, 'pack');
      git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'a');
      const at = path.join(base, OLD, name);
      git(repo, 'worktree', 'add', '-q', '-b', 'piplup/' + name, at);
      git(at, 'submodule', '--quiet', 'update', '--init');
      f.worktrees.push({ name, repo, branch: 'piplup/' + name, head: git(at, 'rev-parse', 'HEAD') });
    }
  }
  return f;
}

/** Every file, link and database row under the floor, with the floor's own path taken out. Left out: git's own folders, the
 *  request and journal folders, the Boss's mail, the log, and the rename record (its times differ between runs). */
function snapshot(f, { only = () => true } = {}) {
  const out = {};
  const skip = new Set([path.join(f.harnessReal, 'hive', 'agent-rename-queue'), path.join(f.harnessReal, 'hive', 'agent-rename-journal'),
    path.join(f.harnessReal, 'hive', 'agents', BOSS), path.join(f.harnessReal, 'hive', path.basename(f.file.log)), path.join(f.harnessReal, 'hive', 'agent-renames.json'),
    path.join(f.harnessReal, 'hive', 'agent-identities.json')]);
  const clean = (s) => s.split(f.root).join('ROOT').split(dashed(f.root)).join('ROOT-DASHED');
  const walk = (at) => {
    for (const name of fs.readdirSync(at).sort()) {
      const p = path.join(at, name);
      if (name === '.git' || skip.has(p) || /-(wal|shm|journal)$/.test(name)) continue;
      const st = fs.lstatSync(p);
      const key = clean(p);
      if (st.isDirectory()) { if (only(p)) out[key + '/'] = 'folder'; walk(p); continue; }
      if (!only(p)) continue;
      if (st.isSymbolicLink()) out[key] = '-> ' + clean(fs.readlinkSync(p));
      else if (/\.(sqlite3?|db)$/.test(name)) {
        out[key] = clean(JSON.stringify(rows(p, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((x) => [x.name, rows(p, 'SELECT * FROM "' + x.name + '"')])));
      } else out[key] = clean(fs.readFileSync(p, 'utf8'));
    }
  };
  walk(f.root);
  return out;
}

const ask = (f, id = OLD, name = 'Prinplup', extra = {}) => rename.requestAgentRename(f.places, { id, name, ...extra });
const run = async (f, hooks = {}) => rename.runQueuedRenames(f.places, hooks);
/** Ask and run, and require that it went through. */
async function renamed(f, id = OLD, name = 'Prinplup', extra = {}) {
  const asked = await ask(f, id, name, extra);
  assert.equal(asked.ok, true, asked.error);
  const [r] = await run(f);
  assert.equal(r?.result, 'renamed', JSON.stringify(r));
  return r;
}
class Stop extends Error {}
/** Runs until the hook says stop, as a killed process would. */
async function runUntil(f, stopWhen, beforeStep) {
  await assert.rejects(async () => run(f, { beforeStep, afterStep: (s) => { if (stopWhen(s)) throw new Stop('stopped after ' + s.name); } }), Stop);
}
const failAt = (name) => (s) => { if (s.name === name && !s.undo) throw new Error('disk full at ' + s.name); };
async function steps(f) {
  const seen = [];
  await run(f, { afterStep: (s) => { seen.push(s); } });
  return seen;
}
const mailIn = (f, box) => fs.readdirSync(path.join(f.agent(BOSS), box)).filter((n) => n.endsWith('.json')).map((n) => json(path.join(f.agent(BOSS), box, n)));
const bossMail = (f) => [...mailIn(f, 'inbox'), ...mailIn(f, 'inbox/.done')];
const fileCount = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')).length : 0);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

module.exports = {
  OLD, NEW, THIRD, OTHER, BOSS, SESSION, HASH, TAG, loadTs, rename, renames, sweep, identity, floor, snapshot, put, json, change, git, db, rows, lock,
  ask, run, renamed, runUntil, failAt, steps, bossMail, fileCount, dashed, sha
};
