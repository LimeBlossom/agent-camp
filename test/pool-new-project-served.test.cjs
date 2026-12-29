'use strict';

// A newly registered project is served with no list to update, and a card no worker could ever start reaches the Boss
// at once, however busy the workers are. Seeded from 2026-12-28: LitRPGEngine was the project focus and in no worker's list.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-new-project-'));
const noop = new Proxy(function () {}, { get: () => noop, apply: () => undefined });
const load = Module._load;
Module._load = function (req, ...rest) {
  if (req !== 'electron') return load.call(this, req, ...rest);
  return new Proxy({}, { get: (_t, k) => (k === 'app' ? { getPath: () => userData, isPackaged: false } : noop) });
};
test.after(() => rmTree(userData));

const poolAssignment = loadTs('src/main/poolAssignment.ts');
const { planPoolClaim, settlePoolPass, PoolStallWatch, PoolStallMail } = poolAssignment;

const NOW = Date.parse('2026-12-28T15:53:00Z');
const card = (id, project, extra = {}) => ({ id, title: id, status: 'todo', dependsOn: [], priority: 'high', createdAt: '2026-12-28T15:53:00Z', project, assignment: 'pool', kind: 'code', ...extra });
const worker = (id, extra = {}) => ({ id, role: 'Software Developer', dormant: true, restorable: true, live: false, idle: false, kinds: ['code', 'research'], projects: ['PokeCamp', 'WWR'], needs: ['unity', 'network'], ...extra });
const doing = (id, assignee) => card(id, 'WWR', { status: 'doing', assignee });
const busy = [doing('a', 'bulbasaur'), doing('b', 'grookey')];
const workers = [worker('bulbasaur'), worker('grookey')];

function passes(state, { told } = {}) {
  const mails = [];
  const stallMail = new PoolStallMail(told);
  const watch = new PoolStallWatch();
  const run = (cards, now = NOW, extra = {}) => settlePoolPass({
    cards, state: { ...state, ...extra }, proposal: null, queuedCount: cards.length, now, watch, stallMail,
    claim: () => false, promoteIdle: () => {}, log: () => {}, warn: () => {}, noteTasksChanged: () => {},
    mailBoss: (subject, body) => mails.push({ subject, body })
  });
  return { mails, run };
}

test('a card in a project no worker takes mails the Boss on the first pass, with every worker busy', () => {
  const { mails, run } = passes({ workers });
  run([...busy, card('lit1', 'LitRPGEngine'), card('lit2', 'LitRPGEngine')]);
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, /2 cards in project LitRPGEngine, which no pool worker takes \(lit1, lit2\)/);
});

const HOUR = 60 * 60_000;
/** A told store that outlives one PoolStallMail, as the hive file does across restarts. */
function toldStore() {
  let saved = {};
  return { load: () => saved, save: (told) => { saved = told; } };
}

test('a newly stuck card of a told cause mails again and is named; otherwise the cause repeats once a day', () => {
  const told = toldStore();
  const first = passes({ workers }, { told });
  const one = [card('lit1', 'LitRPGEngine')], two = [...one, card('lit2', 'LitRPGEngine')];
  first.run(one);
  first.run(one, NOW + HOUR);
  assert.equal(first.mails.length, 1);
  first.run(two, NOW + 2 * HOUR);
  assert.equal(first.mails.length, 2);
  assert.match(first.mails[1].body, /newly stuck: lit2/);
  const restarted = passes({ workers }, { told });
  restarted.run(two, NOW + 25 * HOUR);
  assert.equal(restarted.mails.length, 0, 'a day has not passed since the last mail');
  restarted.run(two, NOW + 26 * HOUR);
  assert.equal(restarted.mails.length, 1);
  assert.match(restarted.mails[0].body, /2 cards in project LitRPGEngine/);
  assert.doesNotMatch(restarted.mails[0].body, /newly stuck/);
});

test('the repeat interval is read from config, and a bad value falls back to a day and is reported', () => {
  const { configuredPoolWorkers } = poolAssignment;
  assert.equal(configuredPoolWorkers({ unservableRepeatHours: 2 }, {}).repeatMs, 2 * HOUR);
  assert.deepEqual(configuredPoolWorkers({}, {}), { configured: [], problems: [], repeatMs: 24 * HOUR });
  for (const bad of [0, -3, '12', NaN]) {
    const out = configuredPoolWorkers({ unservableRepeatHours: bad }, {});
    assert.equal(out.repeatMs, 24 * HOUR);
    assert.match(out.problems[0], /unservableRepeatHours/);
  }
  const { mails, run } = passes({ workers, repeatMs: 2 * HOUR });
  run([card('lit1', 'LitRPGEngine')]);
  run([card('lit1', 'LitRPGEngine')], NOW + 2 * HOUR);
  assert.equal(mails.length, 2);
});

test('a bad roles entry and an unknown worker need are reported', () => {
  const out = poolAssignment.configuredPoolWorkers(
    { roles: { Painter: { kinds: 'code' } }, workers: { w: { kinds: ['code'], projects: ['WWR'], needs: ['unity', 'gpu'] } } },
    { w: { role: 'Software Developer' } });
  assert.equal(out.problems.length, 2);
  assert.match(out.problems.join('; '), /Painter/);
  assert.match(out.problems.join('; '), /unknown need "gpu"/);
  assert.deepEqual(out.configured[0].needs, ['unity']);
});

test('refused cards, broken projects and bad config values are causes; waits and busy fits are not', () => {
  const { mails, run } = passes({
    workers: [], configured: workers, configProblems: ['pool worker x has a bad "kinds" or "projects" value in config.json, so it claims nothing'],
    projectProblem: (p) => (p === 'Typo' ? 'no entry' : undefined)
  });
  run([
    ...busy,
    card('fits', 'WWR'),
    card('blocked', 'LitRPGEngine', { dependsOn: ['a'] }),
    card('backlog', 'LitRPGEngine', { backloggedAt: '2026-12-28T00:00:00Z' }),
    card('lime', 'LitRPGEngine', { humanQA: [{ q: 'which?' }] }),
    card('merging', 'WWR', { approveAction: { kind: 'merge' } }),
    card('parked', 'WWR', { reviewPassed: { branch: 'b' }, releasedBy: 'grookey' })
  ]);
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, /bad "kinds" or "projects" value/);
  assert.doesNotMatch(mails[0].body, /blocked|backlog|lime|merging|parked|fits/);
  run([card('t', 'Typo'), card('k', 'WWR', { kind: 'paint' })]);
  assert.match(mails[1].body, /project Typo, which has no usable projects\.json entry/);
  assert.match(mails[1].body, /WWR: Pool cards require generic code/);
});

test('a general worker claims a card of a newly registered project; a specialist and an excluding worker do not', () => {
  const cards = [card('lit1', 'LitRPGEngine')];
  const claim = (projects) => planPoolClaim(cards, { doneHeld: () => false, workers: [worker('w', { projects })] })?.assignee;
  assert.equal(claim({ except: ['Vault'] }), 'w');
  assert.equal(claim({ except: ['LitRPGEngine'] }), undefined);
  assert.equal(claim(['PokeCamp']), undefined);
  assert.equal(claim({ exclude: [] }), undefined, 'a misspelled key takes nothing');
});

test('the idle reasons and the fallback worker read the same projects rule', () => {
  const general = worker('w', { projects: { except: ['Vault'] } });
  const { poolIdleReport } = loadTs('src/main/poolIdleReasons.ts');
  const report = poolIdleReport([card('v', 'Vault')], { doneHeld: () => false, workers: [general] }, { skipped: {} });
  assert.equal(report.workers.w.code, 'projects');
  const { fallbackWorkerFor } = loadTs('src/main/hivePool.ts');
  const hive = { knownPoolWorkers: () => new Set(['w']), isAgentUnavailableOrOff: () => false, busyCardOf: () => undefined, poolWorkerConfigSource: () => general };
  assert.equal(fallbackWorkerFor.call(hive, card('lit', 'LitRPGEngine'), []), 'w');
  assert.equal(fallbackWorkerFor.call(hive, card('v', 'Vault'), []), undefined);
});

test('the old lists move over once: general workers exclude what they lacked, specialists keep their list', () => {
  const { migratePoolProjects, enrollmentFor } = loadTs('src/main/poolEnroll.ts');
  const { parsePoolRoles } = loadTs('src/shared/poolRoles.ts');
  const before = {
    roles: { 'Poke Camp Developer': { kinds: ['code'], projects: ['PokeCamp'] } },
    workers: {
      quaxly: { kinds: ['research'], projects: ['PokeCamp', 'WWR'] },
      totodile: { kinds: ['code'], projects: ['PokeCamp'] },
      gone: { kinds: ['code'], projects: ['WWR'] }
    }
  };
  const agents = { quaxly: { role: 'Research Assistant' }, totodile: { role: 'Poke Camp Developer' } };
  const done = migratePoolProjects(before, agents, ['PokeCamp', 'WWR', 'Vault']);
  assert.deepEqual(done.excluded, { quaxly: ['Vault'] });
  assert.deepEqual(done.poolAssignment.workers.quaxly, { kinds: ['research'], projects: { except: ['Vault'] } });
  assert.deepEqual(done.poolAssignment.workers.totodile, before.workers.totodile);
  assert.deepEqual(done.poolAssignment.workers.gone, before.workers.gone);
  assert.equal(migratePoolProjects(done.poolAssignment, agents, ['PokeCamp', 'WWR', 'Vault', 'New']), null);
  const joined = enrollmentFor('new', 'Research Assistant', done.poolAssignment.workers, agents, parsePoolRoles().roles);
  assert.deepEqual(joined.projects, { except: ['Vault'] });
});

test('the focus carries a note while no configured worker takes the focused project', (t) => {
  const pool = loadTs('src/main/mainPool.ts');
  const mainBoot = loadTs('src/main/mainBoot.ts');
  const { writeConfig } = loadTs('src/main/config.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-focus-note-'));
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify(['WWR', 'LitRPGEngine'].map((name) => ({ name, repo: null }))));
  const saved = mainBoot.hive;
  mainBoot.hive = { root: () => root, appendLog() {}, registry: () => ({ godId: 'boss', agents: { w: { role: 'Software Developer' } } }) };
  t.after(() => { mainBoot.hive = saved; rmTree(root); });
  writeConfig({ poolAssignment: { workers: { w: { kinds: ['code'], projects: ['WWR'] } } } });
  const { writeProjectFocus } = loadTs('src/main/projectFocus.ts');
  writeProjectFocus(root, 'LitRPGEngine', 'lime');
  assert.equal(pool.projectFocusNow().note, 'No pool worker takes LitRPGEngine, so its cards will not start.');
  writeProjectFocus(root, 'WWR', 'lime');
  assert.equal(pool.projectFocusNow().note, undefined);
});

/** The real scheduled pass over a hive stub; returns the Boss mail it sends. */
async function scheduledPass(t, hive) {
  const pool = loadTs('src/main/mainPool.ts');
  const mainBoot = loadTs('src/main/mainBoot.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-fault-'));
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'WWR', repo: null }, { name: 'Vault', repo: null }]));
  const mails = [];
  // Camp's start builds it; each pass here gets its own, so one test's mail does not quiet the next.
  pool.poolStallMail = new PoolStallMail();
  const saved = mainBoot.hive;
  mainBoot.hive = { root: () => root, appendLog() {}, send: (m) => mails.push(m), registry: () => ({ godId: 'boss', agents: { w: { role: 'Software Developer' } } }), ...hive };
  t.after(() => { mainBoot.hive = saved; rmTree(root); });
  t.mock.method(console, 'error', () => {});
  pool.schedulePoolPass();
  await new Promise(setImmediate);
  return mails;
}

test('the Boss is told when the pool pass itself throws', async (t) => {
  const mails = await scheduledPass(t, { reclaimUnavailablePoolCards: () => { throw new Error('ledger unreadable'); } });
  const mail = mails.find((m) => m.subject === 'Pool fault: the pool assignment pass failed');
  assert.match(mail.body, /ledger unreadable/);
  assert.equal(mail.to, 'boss');
});

test('a failed project list migration is reported and the pass still runs; the old config is kept first', async (t) => {
  const { writeConfig, setConfigFileStore, configPath } = loadTs('src/main/config.ts');
  writeConfig({ poolAssignment: { workers: { w: { kinds: ['code'], projects: ['WWR'] } } } });
  // An earlier test's pass migrated its own config.
  for (const f of fs.readdirSync(userData)) if (f.includes('.before-pool-projects')) fs.unlinkSync(path.join(userData, f));
  // Loading the config may re-save it, so the copies are compared by the lists they hold.
  const lists = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).poolAssignment;
  const before = lists(configPath());
  setConfigFileStore({
    stat: (p) => fs.statSync(p), exists: (p) => fs.existsSync(p), read: (p) => fs.readFileSync(p, 'utf8'),
    mkdirp: () => {}, write: () => { throw new Error('config is read-only'); }
  });
  t.after(() => setConfigFileStore());
  let ran = 0;
  const hive = { reclaimUnavailablePoolCards: () => { ran++; } };
  const mails = await scheduledPass(t, hive);
  assert.equal(ran, 1);
  assert.match(mails.find((m) => /moving the pool project lists over/.test(m.subject)).body, /config is read-only/);
  assert.deepEqual(lists(`${configPath()}.before-pool-projects`), before);

  // A later, different config gets its own copy; the first one stays.
  setConfigFileStore();
  writeConfig({ poolAssignment: { workers: { w: { kinds: ['research'], projects: ['WWR'] } } } });
  const changed = lists(configPath());
  await scheduledPass(t, hive);
  assert.deepEqual(lists(`${configPath()}.before-pool-projects`), before);
  assert.deepEqual(lists(`${configPath()}.before-pool-projects.1`), changed);
});
