'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { cardSteps, isTestsStep } = loadTs('src/shared/cardSteps.ts');

const FILE = 'test/done-archive-sweep-5368.test.cjs';

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-deflake-card-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  hive.writeTasks([{ id: 'task-merging', title: 'Some merge', status: 'doing', project: 'PokeCamp', priority: 'high', dependsOn: [] }]);
  const deflakes = () => hive.tasks().tasks.filter((x) => x.title === `Deflake ${FILE}`);
  const logRows = () => { hive.appends.flushSync(); return logText(hive).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)); };
  const logKinds = () => logRows().map((r) => r.kind);
  return { hive, deflakes, logKinds, logRows };
}

test('a gate flake files a high-priority pool deflake card naming the file and test, and still logs suite-flake', async (t) => {
  const { hive, deflakes, logKinds, logRows } = await floor(t);
  hive.suiteFlakeSeen('task-merging', { file: FILE, test: 'concurrent takeover of a stale lock never loses a line' });
  const cards = deflakes();
  assert.equal(cards.length, 1);
  const c = cards[0];
  assert.equal(c.status, 'todo');
  assert.equal(c.assignment, 'pool');
  assert.equal(c.priority, 'high');
  assert.equal(c.project, 'PokeCamp');
  assert.equal(c.tests, false);
  assert.equal(cardSteps(c).some(isTestsStep), false, 'a test-only deflake card has no tests step to get stuck on');
  assert.match(c.id, /^deflake-done-archive-sweep-5368-/);
  assert.ok(c.description.includes('- concurrent takeover of a stale lock never loses a line ('));
  assert.ok(c.description.includes('task-merging'));
  const row = logRows().find((r) => r.kind === 'suite-flake');
  assert.equal(row.cardId, 'task-merging');
  assert.equal('card' in row, false);
  assert.equal(row.file, FILE);
  assert.ok(logKinds().includes('deflake-card-filed'));
  assert.equal(hive.inbox('god-1').length, 0, 'the Boss is not mailed');
});

test('later flakes in the same file extend the open card once per new test, never a second card', async (t) => {
  const { hive, deflakes } = await floor(t);
  hive.suiteFlakeSeen('task-merging', { file: FILE, test: 'a' });
  hive.suiteFlakeSeen(null, { file: FILE, test: 'a' });
  hive.suiteFlakeSeen(null, { file: FILE, test: 'b' });
  const cards = deflakes();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].description.split('\n').filter((l) => l.startsWith('- a (')).length, 1);
  assert.equal(cards[0].description.split('\n').filter((l) => l.startsWith('- b (')).length, 1);
});

test('a flake after the deflake card is done files a fresh card', async (t) => {
  const { hive, deflakes } = await floor(t);
  hive.suiteFlakeSeen(null, { file: FILE, test: 'a' });
  const first = deflakes()[0];
  assert.ok(hive.patchTask(first.id, { status: 'done' }));
  await new Promise((r) => setTimeout(r, 2));
  hive.suiteFlakeSeen(null, { file: FILE, test: 'a' });
  const open = deflakes().filter((c) => c.status !== 'done');
  assert.equal(open.length, 1);
  assert.notEqual(open[0].id, first.id);
});

function gateRun(hive, flakes) {
  const fileLevelOnly = flakes.every((f) => !f.test);
  flakes.forEach((f, gateIndex) => hive.suiteFlakeSeen('task-merging', { ...f, gateFlakes: flakes.length, gateFileLevelOnly: fileLevelOnly, gateIndex }));
}

test('7 simultaneous file-level flakes in one gate run file no deflake cards and log one gate-load row', async (t) => {
  const { hive, deflakes, logKinds, logRows } = await floor(t);
  gateRun(hive, ['931', '857', '857-b', '857-c', 'auto-merge-timing-ruling', 'batch-gate-b', 'x'].map((n) => ({ file: `test/${n}.test.cjs`, test: '' })));
  assert.equal(deflakes().length, 0);
  assert.equal(logKinds().filter((k) => k === 'suite-flake').length, 7, 'every flake is still logged');
  const load = logRows().filter((r) => r.kind === 'gate-load');
  assert.equal(load.length, 1);
  assert.equal(load[0].flakes, 7);
  assert.equal(load[0].fileLevelOnly, true);
});

test('more than a few assertion-level flakes in one gate run is also a load event', async (t) => {
  const { hive, deflakes } = await floor(t);
  gateRun(hive, ['a', 'b', 'c', 'd'].map((n) => ({ file: `test/${n}.test.cjs`, test: 'x' })));
  assert.equal(deflakes().length, 0);
});

test('a lone assertion-level flake in a gate run still files one card', async (t) => {
  const { hive, deflakes } = await floor(t);
  gateRun(hive, [{ file: FILE, test: 'a' }]);
  assert.equal(deflakes().length, 1);
});

test('two assertion-level flakes in one gate run still file their cards', async (t) => {
  const { hive } = await floor(t);
  gateRun(hive, [{ file: FILE, test: 'a' }, { file: 'test/other.test.cjs', test: 'b' }]);
  assert.equal(hive.tasks().tasks.filter((x) => String(x.title).startsWith('Deflake ')).length, 2);
});

test('a deflake card has no tests step even when tests is stored true; a normal code card keeps it (the judge still holds that one)', () => {
  for (const c of [{ id: 'deflake-x-1', title: 'Deflake test/x.test.cjs', kind: 'code', tests: true }, { id: 'task-1', title: 'Deflake test/y.test.cjs', kind: 'code' }, { id: 'deflake-z', title: 'z', tests: true }]) {
    assert.equal(cardSteps(c).some(isTestsStep), false, JSON.stringify(c));
  }
  assert.equal(cardSteps({ id: 'task-2', title: 'Add a thing', kind: 'code' }).some(isTestsStep), true);
});

// A whole-file timeout on an overloaded machine is the machine's: no test edit can fix it. The flake carries the load
// read when the file timed out; the machine passed to suiteFlakeSeen is the one at report time, and never decides it.
const timeoutAt = (load1) => ({ file: FILE, test: FILE, message: 'test timed out after 120000ms', timeout: true, load: { load1, cpus: 32 } });
const timedOut = timeoutAt(175);
const calmTimedOut = timeoutAt(8);
const OVERLOADED = () => ({ load1: 175, cpus: 32 });
const CALM = () => ({ load1: 8, cpus: 32 });

test('a whole-file timeout on an overloaded machine logs gate-load and files no card', async (t) => {
  const { hive, deflakes, logKinds, logRows } = await floor(t);
  hive.suiteFlakeSeen('task-merging', timedOut, undefined, CALM);
  assert.equal(deflakes().length, 0);
  assert.ok(logKinds().includes('suite-flake'), 'the flake is still logged');
  const [row, ...more] = logRows().filter((r) => r.kind === 'gate-load');
  assert.equal(more.length, 0);
  assert.equal(row.load1, 175);
  assert.equal(row.cpus, 32);
  assert.deepEqual(row.files, [FILE]);
});

test('a whole-file timeout on an overloaded machine does not extend an open card', async (t) => {
  const { hive, deflakes, logKinds } = await floor(t);
  hive.suiteFlakeSeen(null, { file: FILE, test: 'a' }, undefined, CALM);
  const before = deflakes()[0].description;
  hive.suiteFlakeSeen('task-merging', timedOut, undefined, OVERLOADED);
  assert.equal(deflakes()[0].description, before);
  assert.equal(logKinds().includes('deflake-card-extended'), false);
});

test('a whole-file timeout without overload still files a card', async (t) => {
  const { hive, deflakes } = await floor(t);
  hive.suiteFlakeSeen('task-merging', timeoutAt(32), undefined, OVERLOADED);
  assert.equal(deflakes().length, 1);
});

test('a failed assertion and a crash still file a card on an overloaded machine', async (t) => {
  const { hive, deflakes } = await floor(t);
  hive.suiteFlakeSeen('task-merging', { file: FILE, test: 'a', message: 'expected 1' }, undefined, OVERLOADED);
  hive.suiteFlakeSeen('task-merging', { file: 'test/crash.test.cjs', test: 'test/crash.test.cjs', message: 'test failed' }, undefined, OVERLOADED);
  assert.equal(deflakes().length, 1);
  assert.equal(hive.tasks().tasks.filter((x) => x.title === 'Deflake test/crash.test.cjs').length, 1);
});

test('a timeout whose load was not read files a card', async (t) => {
  const { hive, deflakes } = await floor(t);
  const { load, ...unread } = calmTimedOut;
  hive.suiteFlakeSeen('task-merging', unread, undefined, OVERLOADED);
  assert.equal(deflakes().length, 1);
});
