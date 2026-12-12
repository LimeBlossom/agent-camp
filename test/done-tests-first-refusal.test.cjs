'use strict';

// A worker's done on a code card whose tests step never sent testsReady is refused back to the worker at
// once: the done is not routed to the Boss, the card is not parked, nothing merges, and the reply names the
// missing testsReady. The tests-first checkpoint is what the card's own steps say a code card runs first
// (card task-20261205151957-1908: Squirtle's 1864 and 1895, Bulbasaur's 1836 went todo to done with no testsReady).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { doneTestsReadyRefusal } = loadTs('src/main/doneTestsReady.ts');
const { AUTO_BLOCK_NOTE } = loadTs('src/main/doneAutoBlock.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const boss = (to) => to === 'boss' || to === 'god';
const READY = {
  branch: 'w1/code-1',
  worktree: '/tmp/w1-code-1',
  head: 'a'.repeat(40),
  then: 'implement',
  uncovered: [],
  declaredAt: '2026-12-05T10:00:00.000Z'
};
const code = (over = {}) => ({ id: 'code-1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', kind: 'code', brief: 'did it', ...over });
const done = (over = {}) => ({ act: 'done', to: 'boss', subject: 'code-1 done', body: 'branch w1/code-1 @ abc1234', ...over });

test('a done on a code card with no testsReady is refused, and the reply names the missing testsReady', () => {
  const r = doneTestsReadyRefusal('w1', done(), [code()], boss, []);
  assert.ok(r, 'refusal expected');
  assert.equal(r.id, 'code-1');
  assert.match(r.reason, /testsReady/);
  assert.match(r.reason, /finish_card \{"cardId":"[^"]+","uncovered":\[/, 'the exact finish_card call is in the reply');
  assert.match(r.reason, /nothing was merged or parked/);
});

test('a card with no kind still runs a tests step first, so its done is refused too', () => {
  assert.ok(doneTestsReadyRefusal('w1', done(), [code({ kind: undefined })], boss, []), 'default steps start with tests');
});

test('a done after testsReady is on the card is not refused', () => {
  assert.equal(doneTestsReadyRefusal('w1', done(), [code({ testsReady: READY })], boss, []), undefined);
});

test('no refusal when the card has no tests step: research, image-making, or an explicit step list without tests', () => {
  assert.equal(doneTestsReadyRefusal('w1', done(), [code({ kind: 'research' })], boss, []), undefined, 'research has nothing to test');
  assert.equal(doneTestsReadyRefusal('w1', done(), [code({ kind: 'image-making' })], boss, []), undefined, 'image-making has no tests step');
  assert.equal(doneTestsReadyRefusal('w1', done(), [code({ steps: [{ title: 'wire it', kind: 'code' }] })], boss, []), undefined, 'the Boss removed the tests step');
});

test('no refusal for a dropped card, a card already done, another recipient, a non-done, or an unresolved name', () => {
  assert.equal(doneTestsReadyRefusal('w1', done(), [code({ merge: false })], boss, []), undefined, 'dropped card');
  assert.equal(doneTestsReadyRefusal('w1', done(), [code({ status: 'done' })], boss, []), undefined, 'already done');
  assert.equal(doneTestsReadyRefusal('w1', done({ to: 'w2' }), [code()], boss, []), undefined, 'not to the Boss');
  assert.equal(doneTestsReadyRefusal('w1', done({ act: 'inform' }), [code()], boss, []), undefined, 'not a done');
  assert.equal(doneTestsReadyRefusal('w1', done({ subject: 'x', body: '' }), [code({ id: 'a' }), code({ id: 'b' })], boss, []), undefined, 'two open cards, none named: left to the existing path');
});

test('through the outbox: a done with no testsReady is refused to the worker, the Boss is not mailed, nothing is parked', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-tests-refuse-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([code()]);
  const out = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  fs.writeFileSync(path.join(out, 'a-done.json'), JSON.stringify(done()));
  hive.routeOnce();
  const c = hive.tasks().tasks.find((x) => x.id === 'code-1');
  assert.equal(c.status, 'doing', 'not parked blocked');
  assert.notEqual(c.notes, AUTO_BLOCK_NOTE);
  assert.equal(hive.inbox('god-1').length, 0, 'the Boss is not mailed');
  const back = hive.inbox('w1');
  assert.equal(back.length, 1, 'the worker is told at once');
  assert.match(back[0].body, /testsReady/);
  assert.ok(hive.logTail(100).some((e) => e.kind === 'done-refused-tests-ready' && e.id === 'code-1'));
});
