'use strict';

// Lime's project switches across a Camp restart and an idle worker: a held card keeps its worker, its
// uncommitted files and whatever was waiting on it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { put, age, ageWorktree, fixture, AGENT } = require('../test-support/scratch-reclaim-fixture.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const projectSwitches = loadTs('src/main/projectSwitches.ts');
const { advanceHoldClock, idleOutsideHold } = loadTs('src/shared/limitHold.ts');
const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');
const { createDesignReview } = loadTs('src/main/designReview.ts');
const { JobRunner } = loadTs('src/main/jobRunner.ts');
const tmpSweep = loadTs('src/main/tmpWorktreeSweep.ts');
const { scanForStandup } = loadTs('src/main/standupScan.ts');

const PROJECTS = ['Camp', 'Rulings', 'WWR', 'litrpg'];
const doing = (id, project, extra = {}) => ({
  id, title: id, status: 'doing', assignee: 'w1', claimId: 'c-' + id, branch: 'w1/' + id, dependsOn: [], priority: 'medium',
  createdAt: '2026-12-28T10:00:00Z', project, assignment: 'pool', kind: 'code', ...extra
});

async function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-switch-restart-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks(tasks);
  const only = (project) => projectSwitches.writeProjectSwitches(hive.root(), { only: project }, PROJECTS, 'lime');
  const allOn = () => projectSwitches.writeProjectSwitches(hive.root(), { allOn: true }, PROJECTS, 'lime');
  return { hive, home, only, allOn };
}

const source = indexSource();
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
const tickJs = ts.transpileModule(ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === 'ephemeralWorkerTick').getText(ast), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 }
}).outputText;

/** The shipped spawned-worker controller over a real hive, with one live worker 'w1' idle for three hours. */
function controller(hive, { done = false, maxWorkers, requests = [] } = {}) {
  const now = 3 * 60 * 60_000;
  const s = { killed: [], processed: [] };
  const context = vm.createContext({
    workerTickRunning: false,
    readConfig: () => ({ workerIdleTimeoutMinutes: 20, orchestratorMaySpawn: requests.length > 0, maxConcurrentWorkers: maxWorkers }),
    liveWorkers: new Map([['w1', { spawnedAt: 0 }]]),
    workerSignaledDone: () => done,
    workerTokensUsed: () => 0,
    ptyManager: { idleFor: () => now, kill: (id) => s.killed.push(id) },
    teardownPty: () => {},
    ptyToAgent: new Map(),
    limitWaits: new Map(),
    advanceHoldClock, idleOutsideHold,
    Date: { now: () => now },
    informGod: () => {},
    hive,
    turnsHeld: () => false,
    spawnRequestsDir: () => '/spawn-requests',
    existsSync: () => true,
    readdirSync: () => requests,
    join: path.join,
    hardSpawnRetryAt: new Map(),
    spawnParking: { forget: () => {} },
    processSpawnRequest: async (file) => { s.processed.push(path.basename(file)); },
    renderMessageTemplate: () => '',
    BUNDLED_MESSAGE_TEMPLATES: {},
    preservedWorktrees: new Map(),
    console: { log() {}, warn() {}, error: (e) => { throw e; } }
  });
  vm.runInContext(tickJs, context);
  return { ...s, tick: () => context.ephemeralWorkerTick() };
}

test('a spawned worker on a held card is not reaped, idle or done, until its project is on', async (t) => {
  const f = await floor(t, [doing('c1', 'WWR')]);
  f.only('litrpg');
  for (const done of [false, true]) {
    const c = controller(f.hive, { done });
    await c.tick();
    assert.deepEqual(c.killed, [], done ? 'its done is held, not delivered' : 'idle only because Lime switched it off');
  }
  f.allOn();
  const c = controller(f.hive);
  await c.tick();
  assert.deepEqual(c.killed, ['w1']);
});

test('a parked spawned worker does not take a slot from a project that is on', async (t) => {
  const f = await floor(t, [doing('c1', 'WWR')]);
  f.only('litrpg');
  const c = controller(f.hive, { maxWorkers: 1, requests: ['next.json'] });
  await c.tick();
  assert.deepEqual(c.processed, ['next.json']);
});

test('the clean-up leaves the uncommitted files of a held card where they are', async (t) => {
  const f = fixture(t);
  const hiveRoot = path.join(f.root, 'hive');
  put(hiveRoot, 'registry.json', JSON.stringify({ agents: { [AGENT]: { name: 'Tester', cwd: f.root } } }));
  put(hiveRoot, 'tasks.json', JSON.stringify({ tasks: [doing('c1', 'WWR', { assignee: AGENT })] }));
  put(hiveRoot, projectSwitches.PROJECT_SWITCHES_FILE, JSON.stringify({ off: ['WWR'] }));
  const real = tmpSweep.sweepTmpWorktrees;
  tmpSweep.sweepTmpWorktrees = () => {};
  t.after(() => { tmpSweep.sweepTmpWorktrees = real; });

  const wt = f.wt('Game-c1');
  const days = 30;
  const when = new Date(Date.now() - days * 86_400_000).toISOString();
  const env = { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when };
  put(wt, 'notes.txt');
  for (const args of [['add', 'notes.txt'], ['commit', '-qm', 'notes']]) {
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', wt, ...args], { env, stdio: 'ignore' });
  }
  put(wt, 'half-done.txt');
  const loose = path.join(f.own, 'c1-output');
  put(loose, 'out.bin');
  age(wt, days);
  ageWorktree(wt, days);
  age(loose, days);

  const scan = () => scanForStandup({ hiveRoot, registeredRepos: [f.repo], scratchRoot: f.scratch, home: f.root, strayDirs: [] }, () => {});
  await scan();
  assert.ok(fs.existsSync(path.join(wt, 'half-done.txt')), 'the worktree was archived away');
  assert.ok(fs.existsSync(path.join(loose, 'out.bin')), 'the scratch item was moved to holding');

  fs.rmSync(path.join(hiveRoot, projectSwitches.PROJECT_SWITCHES_FILE));
  await scan();
  assert.equal(fs.existsSync(wt), false, 'with the project on the clean-up takes it as before');
});

test('a spawn request for a held card is refused before anything is launched', async (t) => {
  const f = await floor(t, [doing('c1', 'WWR')]);
  f.only('litrpg');
  const js = ts.transpileModule(ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === 'processSpawnRequest').getText(ast), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const said = [];
  const archived = [];
  const context = vm.createContext({
    hive: f.hive,
    hardSpawnRetryAt: new Map(),
    spawnParking: { forget: () => {} },
    readFileSync: () => JSON.stringify({ id: 'job', objective: 'finish c1', cwd: f.home, cardId: 'c1' }),
    spawnedForFromRequest: loadTs('src/shared/spawnedWorkers.ts').spawnedForFromRequest,
    spawnWorkerId: () => { throw new Error('went on past the switch'); },
    informGod: (subject) => said.push(subject),
    archiveRequest: (_file, status) => archived.push(status),
    basename: path.basename,
    console
  });
  vm.runInContext(js, context);
  await context.processSpawnRequest('/spawn-requests/job.json');
  assert.deepEqual(archived, ['.failed']);
  assert.match(said.join(), /c1 is in a project Lime switched off/);
});

/** One checkpoint over the hive's saved waits, as one Camp process has it. */
function checkpoint(f, { live = true } = {}) {
  const s = { settled: [], told: [], fresh: [] };
  const card = { id: 'c1', assignee: 'w1', status: 'doing' };
  const cp = createTestsCheckpoint({
    turnsHeld: () => false,
    heldOff: (id) => f.hive.heldOffId(id),
    waits: projectSwitches.checkpointWaits(() => f.hive.root()),
    agent: () => ({ id: 'w1', name: 'Worker', isGod: false, role: 'Developer', current: { provider: 'claude', model: 'm' }, walk: [], live }),
    card: () => card,
    writeHandoff: async () => {},
    settle: (id, note, outcome) => s.settled.push(outcome),
    holdMail: () => {},
    releaseMail: () => {},
    tell: (id, cardId) => s.told.push(cardId),
    switcher: { freshRestart: async (id) => { s.fresh.push(id); return { ok: true, state: 'applied' }; } },
    ledger: () => {}
  });
  return { s, cp };
}

test('a checkpoint wait held by a switch comes back after a restart, and runs once the project is on', async (t) => {
  const f = await floor(t, [doing('c1', 'WWR')]);
  f.only('litrpg');
  const ready = { branch: 'w1/c1', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement' };
  const first = checkpoint(f);
  await first.cp.onSignal('w1', 'c1', ready);
  assert.deepEqual(first.s.settled, []);

  // After the restart the worker is dormant: a held card must still settle and mail nothing.
  const off = checkpoint(f, { live: false });
  await off.cp.resumeHeld();
  assert.deepEqual([off.s.settled, off.s.told], [[], []]);

  f.allOn();
  const on = checkpoint(f, { live: false });
  await on.cp.resumeHeld();
  assert.deepEqual([on.s.settled, on.s.told], [['no-restart'], ['c1']]);
  const again = checkpoint(f, { live: false });
  await again.cp.resumeHeld();
  assert.deepEqual(again.s.settled, [], 'replayed once');
});

test('a design review held by a switch runs from the card after a restart', async (t) => {
  const f = await floor(t, [doing('c1', 'WWR', { designReview: { state: 'pending', step: 1, requestedAt: '2026-12-28T10:00:00Z', rows: [] } })]);
  f.only('litrpg');
  const runs = [];
  const review = () => createDesignReview({
    heldOff: (id) => f.hive.heldOffId(id),
    card: (id) => f.hive.cardRecord(id),
    now: () => 0,
    runReview: async ({ cardId }) => { runs.push(cardId); return { ok: false, stdout: '' }; },
    patchCard: () => {}, tell: () => {}, notifyBoss: () => {}, ledger: () => {}
  });
  await review().resumePending(f.hive.tasks().tasks);
  assert.deepEqual(runs, []);
  f.allOn();
  await review().resumePending(f.hive.tasks().tasks);
  assert.deepEqual(runs, ['c1']);
});

test('the Boss closing a held card merges it with no pre-merge review', async (t) => {
  const reviewed = require('../test-support/reviewer-closeout-2441-fixture.cjs');
  const f = await reviewed.floor(t);
  const asked = [];
  f.hive.setMergeReviewer({ reviewBranch: async (o) => { asked.push(o.head); return { ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] }; } });
  fs.writeFileSync(path.join(f.hive.root(), projectSwitches.PROJECT_SWITCHES_FILE), JSON.stringify({ off: [f.card().project] }));
  assert.equal(f.hive.heldOffId(reviewed.ID), true);
  const outbox = path.join(f.hive.root(), 'agents', 'god-1', 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(outbox, 'close.json'), JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: reviewed.ID, status: 'done', tokens: reviewed.TOKENS, result: 'closing by hand' } }));
  await f.hive.routeOnce();
  await reviewed.quiet(f);
  assert.deepEqual(asked, []);
  assert.notEqual(f.tip(), f.base, 'the close still merged');
});

const resultMail = (f, id, extra) => {
  const dir = path.join(f.hive.agentDir('w1'), 'inbox');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, from: 'job-runner', to: 'w1', act: 'inform', subject: `[job] ${id} passed`, body: 'x', ...extra }));
};
const waking = (f) => f.hive.wakingInbox('w1').map((m) => m.id);

test('a job or Unity result that names no card does not wake a worker whose doing cards are all held', async (t) => {
  const f = await floor(t, [doing('c1', 'WWR')]);
  resultMail(f, 'j1');
  f.only('litrpg');
  assert.deepEqual(waking(f), []);
  f.hive.writeTasks([doing('c1', 'WWR'), doing('c2', 'litrpg')]);
  assert.deepEqual(waking(f), ['j1'], 'it may be the running card\'s result');
  f.allOn();
  assert.deepEqual(waking(f), ['j1']);
});

test('a job result mail carries the card its request named', async (t) => {
  const f = await floor(t, [doing('c1', 'WWR'), doing('c2', 'litrpg')]);
  const sent = [];
  const runner = new JobRunner({ hiveRoot: () => f.hive.root(), card: () => null, log: () => {}, notify: (...args) => sent.push(args) });
  const dir = path.join(f.home, 'results');
  runner.finish(f.hive.root(), 'w1', 'j1', path.join(dir, 'none.json'), { kind: 'command', cardId: 'c1' }, dir, { ok: true, exitCode: 0, durationSec: 1, output: '' });
  assert.equal(sent[0][3], 'c1');
});
