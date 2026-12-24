'use strict';

// A WWR target that is red on its own gate baseline opens one card per repo and target.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { runGtMergeSuite, clearGtBaselineRuns } = loadTs('src/main/gtMergeSuite.ts');

test.beforeEach(() => clearGtBaselineRuns());

const REPO = '/wwr';
const fail = (lane, name) => ({ key: JSON.stringify([lane, name]), label: `${lane}: ${name}`, comparable: true, mustPass: false });
const lane = (tests, failures = []) => ({ tests, failed: failures.length, failures });
const snap = (editReds = [], coreReds = []) => ({ compileErrors: [], core: lane(10, coreReds.map((n) => fail('Core', n))), editMode: lane(698, editReds.map((n) => fail('EditMode', n))) });
const PARAM = 'GravityTactics.Tests.EditMode.BattleUnitPanelTooltipTests.GearHover_ShowsName';
const HDR = 'GravityTactics.Tests.EditMode.MapPictureHdrTests.Renders';

async function floor(t, runs, changed = ['Assets/a.cs']) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-red-baseline-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  hive.writeTasks([]);
  const state = { changed };
  hive.gtSuiteRunner = (plan, options) => runGtMergeSuite(plan, {
    ...options,
    changedPaths: () => state.changed,
    runSnapshot: async (repo, head, signal, lanes) => (lanes === 'core' ? { ...runs[head], editMode: null } : runs[head])
  });
  const gate = (base, candidate) => hive.runGtGate({ repo: REPO, base, candidate }, 'master');
  const cards = () => hive.tasks().tasks.filter((c) => c.redBaseline);
  const logRows = () => { hive.appends.flushSync(); return logText(hive).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)); };
  return { hive, gate, cards, logRows, state };
}

test('a red baseline files one card for the repo and target, and the same red again files nothing', async (t) => {
  const red = snap([PARAM, HDR]);
  const { gate, cards, logRows } = await floor(t, { b1: red, c1: red, c2: red, b2: red, c3: red });
  const out = await gate('b1', 'c1');
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.match(out.line, /also failing on target/);
  assert.equal(cards().length, 1);
  const c = cards()[0];
  assert.equal(c.title, 'WWR master is red: 2 failing tests');
  assert.equal(c.project, 'WWR');
  assert.equal(c.status, 'todo');
  assert.equal(c.assignment, 'pool');
  assert.equal(c.priority, 'high');
  assert.ok(c.description.includes(`- EditMode: ${PARAM}`), c.description);
  assert.ok(c.description.includes('b1'), c.description);
  await gate('b1', 'c2');
  await gate('b2', 'c3');
  assert.equal(cards().length, 1);
  assert.equal(logRows().filter((r) => r.kind === 'red-baseline-card-filed').length, 1);
  assert.equal(logRows().filter((r) => r.kind === 'red-baseline-card-updated').length, 0);
});

test('a green baseline files nothing, whether or not the candidate is red', async (t) => {
  const { gate, cards } = await floor(t, { base: snap(), green: snap(), red: snap([PARAM]) });
  assert.equal((await gate('base', 'green')).ok, true);
  assert.equal((await gate('base', 'red')).ok, false);
  assert.equal(cards().length, 0);
});

test('a changed failing set updates the open card instead of opening another', async (t) => {
  const one = snap([PARAM]);
  const two = snap([PARAM, HDR]);
  const { gate, cards } = await floor(t, { b1: one, c1: one, b2: two, c2: two });
  await gate('b1', 'c1');
  await gate('b2', 'c2');
  assert.equal(cards().length, 1);
  assert.equal(cards()[0].title, 'WWR master is red: 2 failing tests');
  assert.ok(cards()[0].description.includes(`- EditMode: ${HDR}`), cards()[0].description);
});

test('a Core-only baseline does not drop the EditMode failures it never ran', async (t) => {
  const edit = snap([PARAM, HDR]);
  const core = snap([], ['Core.Tests.A']);
  const { gate, cards, state } = await floor(t, { b1: edit, c1: edit, b2: core, c2: core });
  await gate('b1', 'c1');
  state.changed = ['Core/a.cs'];
  await gate('b2', 'c2');
  assert.equal(cards().length, 1);
  assert.deepEqual([...cards()[0].redBaseline.failing].sort(), ['Core: Core.Tests.A', `EditMode: ${PARAM}`, `EditMode: ${HDR}`].sort());
});

test('a long failing list is capped on the card and the title keeps the full count', async (t) => {
  const many = snap(Array.from({ length: 92 }, (_, i) => `T.Case${i}`));
  const { gate, cards } = await floor(t, { base: many, cand: many });
  await gate('base', 'cand');
  const c = cards()[0];
  assert.equal(c.title, 'WWR master is red: 92 failing tests');
  assert.equal(c.description.split('\n').filter((l) => l.startsWith('- EditMode: ')).length, 40);
  assert.ok(c.description.includes('and 52 more'), c.description);
});

test('a finished card does not count as open: a still red target gets a new one', async (t) => {
  const red = snap([PARAM]);
  const { hive, gate, cards } = await floor(t, { b1: red, c1: red, b2: red, c2: red });
  await gate('b1', 'c1');
  assert.ok(hive.patchTask(cards()[0].id, { status: 'done' }));
  await gate('b2', 'c2');
  assert.equal(cards().filter((c) => c.status !== 'done').length, 1);
  assert.equal(cards().length, 2);
});

test('card filing that throws leaves the gate result unchanged and logs a row', async (t) => {
  const red = snap([PARAM]);
  const { hive, gate, cards, logRows } = await floor(t, { base: red, cand: red });
  hive.addTask = () => { throw new Error('ledger is read-only'); };
  const out = await gate('base', 'cand');
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(cards().length, 0);
  assert.match(logRows().find((r) => r.kind === 'red-baseline-card-failed').reason, /ledger is read-only/);
});
