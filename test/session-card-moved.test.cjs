'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * camp-card-switch-changes-worktree. The log of 12-24: the Boss moved camp-declined-merge-keeps-worker to another worker
 * 9 s after its session began to start, while the harness was still exploring the card. The session opened in that
 * card's worktree, took up the worker's next card, in another repo, and finish_card refused it from there.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { execFileSync } = require('node:child_process');
const { indexSource } = require('../test-support/main-source.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logRows } = require('../test-support/hive-log.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { TodoNudger, todoNudgeEligible } = loadTs('src/main/todoNudge.ts');
const { openCards } = loadTs('src/shared/openCards.ts');
const { tasksOf, mailWakesAgent, putPickedFirst } = loadTs('src/shared/dormantWake.ts');
const { cardOwner } = loadTs('src/shared/settleHandoff.ts');

const WORKER = 'bulb-1';

function setEnv(t, vars) {
  for (const [k, v] of Object.entries(vars)) {
    const was = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
    t.after(() => { if (was === undefined) delete process.env[k]; else process.env[k] = was; });
  }
}

/** A floor with two repos and one repo-less project. */
function floor(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-card-moved-')));
  t.after(() => rmTree(base));
  const home = path.join(base, 'user');
  const scratch = path.join(base, 'scratch');
  fs.mkdirSync(home, { recursive: true });
  setEnv(t, { HOME: home, USERPROFILE: home, MD_HIVE_SCRATCH_ROOT: scratch, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined });
  assert.equal(os.homedir(), home, 'home redirect failed; aborting before touching the real home');

  const repo = (name) => {
    const dir = path.join(base, 'repos', name);
    fs.mkdirSync(dir, { recursive: true });
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    git('init', '-q', '-b', 'master');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    return dir;
  };
  const harness = path.join(base, 'harness');
  const hive = new HiveManager(() => harness);
  hive.ensureHive();
  fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([
    { name: 'Camp', repo: repo('camp'), base: 'master' },
    { name: 'WWR', repo: repo('wwr'), base: 'master' },
    { name: 'Rulings', repo: null }
  ]));
  const setCards = (cards) => fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks: cards }));
  const folder = (name) => path.join(scratch, WORKER, name);
  return { hive, setCards, folder, own: path.join(scratch, WORKER) };
}

const card = (id, project, over = {}) => ({ id, title: `title of ${id}`, project, status: 'todo', assignee: WORKER, kind: 'code', ...over });
const spawn = (hive) => hive.ensureAgent({ id: WORKER, name: 'Bulb', provider: 'claude' });

test('a card moved away while its session is being prepared: the session starts in the next card\'s worktree', async (t) => {
  const { hive, setCards, folder } = floor(t);
  const parked = card('wwr-b', 'WWR', { waitingOn: { kind: 'restart', why: 'the Unity run' } });
  const doing = card('wwr-b', 'WWR', { status: 'doing' });
  setCards([card('camp-a', 'Camp'), parked]);
  const explored = [];
  hive.setExplorer(async (c) => {
    explored.push(c.id);
    // The Boss moves the card, and the other card's Unity run ends, while the helper reads.
    if (c.id === 'camp-a') setCards([card('camp-a', 'Camp', { assignee: 'toto-2' }), doing]);
    return { text: 'findings', model: 'helper' };
  });

  const inj = await spawn(hive);

  assert.equal(inj.cwd, folder('wwr-wwr-b'));
  assert.equal(hive.sessionCardOf(WORKER), 'wwr-b');
  assert.deepEqual(explored, ['camp-a', 'wwr-b']);
  const packet = fs.readFileSync(path.join(hive.agentDir(WORKER), 'start-packet.md'), 'utf8');
  assert.match(packet, /title of wwr-b/);
  assert.doesNotMatch(packet, /title of camp-a/);
});

test('the session starts in the folder of the card its prompt names, not of the first open one', async (t) => {
  const { hive, setCards, folder } = floor(t);
  setCards([card('camp-a', 'Camp', { status: 'doing' }), card('wwr-b', 'WWR')]);
  hive.notePickedCard(WORKER, 'wwr-b');

  const inj = await spawn(hive);

  assert.equal(hive.sessionCardOf(WORKER), 'wwr-b');
  assert.equal(inj.cwd, folder('wwr-wwr-b'));
});

/** The real todoNudgeFacts for a live session in `cwd`. */
function factsOf(hive, cwd) {
  const source = indexSource();
  const start = source.indexOf('function todoNudgeFacts(');
  const code = source.slice(start, source.indexOf('\n}', start) + 2);
  const ctx = {
    hive, openCards, tasksOf, mailWakesAgent, cardOwner, todoNudgeEligible, join: path.join,
    existsSync: fs.existsSync, readdirSync: fs.readdirSync, statSync: fs.statSync,
    ptyForAgent: () => 'pty', control: { snapshot: () => ({}) }, closingTime: { isActive: () => false },
    limitHeld: () => false, liveSessions: new Map([[WORKER, { atMs: 0, cwd }]]), isResidentAgent: () => false,
    readConfig: () => ({}), mergeOnlyHolds: () => false, mergeOnlyOn: () => false, lostSendFact: () => ({}),
    liveWorkers: new Set(), keepRunningIds: () => new Set()
  };
  vm.createContext(ctx);
  vm.runInContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
  return ctx.todoNudgeFacts;
}

/** The real lines of the spawn handler that tell the nudger which cards the new session holds. */
function beginAsSpawned(hive, todoNudger) {
  const source = indexSource();
  const start = source.indexOf('const cards = putPickedFirst(hive.offerCards(opts.hive.id');
  const end = source.indexOf('\n', source.indexOf('todoNudger.begin(opts.hive.id', start));
  assert.ok(start > 0 && end > start, 'the spawn handler\'s begin lines moved');
  const code = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(`{${code}}`, { hive, todoNudger, openCards, tasksOf, putPickedFirst, opts: { hive: { id: WORKER } } });
}

/**
 * The log of 12-24: a session is prepared for first-a while next-b is parked. The Boss moves first-a to another
 * worker and next-b's wait ends, so Camp logs the session-card-switch, and then the session's turn ends.
 * The move lands before the session is handed to the nudger (`before`), or while it is live (`after`).
 */
async function movedUnderASession(t, project, when) {
  const f = floor(t);
  const first = card('first-a', project);
  const nextProject = project === 'Camp' ? 'WWR' : project;
  const next = card('next-b', nextProject);
  f.setCards([first, { ...next, waitingOn: { kind: 'restart', why: 'the Unity run' } }]);
  const inj = await spawn(f.hive);
  const closes = [];
  const nudges = [];
  const jobs = [];
  const nudger = new TodoNudger({
    facts: factsOf(f.hive, inj.cwd),
    close: (_id, cards) => { closes.push(cards.map((c) => c.id)); return true; },
    nudge: (_id, cards) => { nudges.push(cards.map((c) => c.id)); return true; },
    ignored: () => {},
    scheduler: { set: (fn) => jobs.push(fn), clear: () => {} }
  });
  const move = () => {
    f.setCards([{ ...first, assignee: 'toto-2' }, { ...next, status: 'doing' }]);
    f.hive.refreshTaskViews(true);
  };
  if (when === 'before') move();
  beginAsSpawned(f.hive, nudger);
  if (when === 'after') move();
  nudger.noteHook(WORKER, 'Stop');
  jobs.splice(0).forEach((fn) => fn());
  const switches = logRows(f.hive)
    .filter((row) => row.kind === 'session-card-switch')
    .map((row) => [row.from, row.to]);
  return { ...f, cwd: inj.cwd, closes, nudges, switches };
}

for (const when of ['before', 'after']) {
  test(`a session switched to a card in another worktree is closed (moved ${when} it began)`, async (t) => {
    const { cwd, folder, closes, nudges, switches } = await movedUnderASession(t, 'Camp', when);
    assert.equal(cwd, folder('camp-first-a'));
    assert.deepEqual(switches, [['first-a', 'next-b']]);
    assert.deepEqual(closes, [['next-b']]);
    assert.deepEqual(nudges, []);
  });
}

test('a session switched to a card in the same folder keeps it', async (t) => {
  const { cwd, own, closes, switches } = await movedUnderASession(t, 'Rulings', 'before');
  assert.equal(cwd, own);
  assert.deepEqual(switches, [['first-a', 'next-b']]);
  assert.deepEqual(closes, []);
});
