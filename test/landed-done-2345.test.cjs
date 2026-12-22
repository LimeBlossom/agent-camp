'use strict';

require('../test-support/fixture-identity.cjs');

// Card 2345: a testsReady refused because the base already passes names the base commits that mention the card and
// tells the worker to send done "landed at <sha>"; that done reaches the Boss as a close-as-landed (merge: false).

const { handledDones } = require('../test-support/done-mail.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { redOnBase } = loadTs('src/main/redOnBase.ts');
const { notCatchingBugReason } = loadTs('src/main/taskPatch.ts');

const CARD = 'task-20261207182742-2287';
const PASSING_TEST = "const t = require('node:test'); const a = require('node:assert'); t('fixed', () => a.equal(require('../src/v.cjs')(), 2));\n";

/** lime/local already carries the fix, committed with the card's number; the worker branch only adds a test that passes. */
function landedRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-landed-2345-'));
  t.after(() => rmTree(dir));
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'lime/local'); fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 1;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'w1/code');
  fs.writeFileSync(path.join(dir, 'test/new.test.cjs'), PASSING_TEST);
  g('add', '-A'); g('commit', '-q', '-m', 'tests');
  const head = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'lime/local');
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 2;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'fix the thing (card 2287)');
  const fix = g('rev-parse', '--short=9', 'HEAD');
  // The worker rebases onto the moved base, as card 2287 did: the merge base now carries the fix.
  g('checkout', '-q', 'w1/code'); g('rebase', 'lime/local');
  return { dir, head: g('rev-parse', 'HEAD'), fix, g };
}

test('a green base run names the base commits that mention the card, and the refusal says to send done "landed at <sha>"', async (t) => {
  const r = landedRepo(t);
  const run = await redOnBase(r.dir, r.head, undefined, CARD);
  assert.equal(run.red, false);
  assert.deepEqual(run.landed, [r.fix]);
  assert.match(notCatchingBugReason(run), new RegExp(`landed at ${r.fix}`));
});

test('no base commit names the card: no landed hint', async (t) => {
  const r = landedRepo(t);
  const run = await redOnBase(r.dir, r.head, undefined, 'task-20261207182742-9999');
  assert.equal(run.landed, undefined);
  assert.doesNotMatch(notCatchingBugReason(run), /landed at/);
});

async function hiveWith(t, tasks, repo) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-landed-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks(tasks);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  return { hive, send: (name, msg) => fs.writeFileSync(path.join(outbox, name), JSON.stringify(msg)) };
}
const card = () => ({ id: CARD, title: 'T', project: 'PokeCamp', assignee: 'w1', status: 'doing', kind: 'code', brief: 'did it', notes: '', dependsOn: [], createdAt: '2026-12-07T00:00:00Z' });

test('a done saying "landed at <sha>" with the sha on the target reaches the Boss, with merge: false and no testsReady demanded', async (t) => {
  const r = landedRepo(t);
  const { hive, send } = await hiveWith(t, [card()], r.dir);
  send('a-done.json', { act: 'done', to: 'boss', subject: `${CARD} done`, body: `landed at ${r.fix}: the fix is already on lime/local.` });
  await hive.routeSettled();
  assert.ok(!hive.logTail(100).some((e) => e.kind === 'done-refused-tests-ready'), 'not held for testsReady');
  assert.equal(hive.tasks().tasks.find((x) => x.id === CARD).merge, false);
  assert.ok(handledDones(hive).some((m) => m.from === 'w1'), 'the Boss got the done');
});

test('a landed claim whose sha is not on the target changes nothing: the done is still held for testsReady', async (t) => {
  const r = landedRepo(t);
  const { hive, send } = await hiveWith(t, [card()], r.dir);
  send('a-done.json', { act: 'done', to: 'boss', subject: `${CARD} done`, body: `landed at ${r.head.slice(0, 9)}` });
  await hive.routeSettled();
  assert.notEqual(hive.tasks().tasks.find((x) => x.id === CARD).merge, false);
  assert.ok(hive.logTail(100).some((e) => e.kind === 'done-refused-tests-ready'));
  assert.equal(hive.inbox('god-1').length, 0);
});

test('a claimed sha on the target whose commit does not name the card changes nothing (card logpoz)', async (t) => {
  const r = landedRepo(t);
  const unrelated = r.g('rev-list', '--max-parents=0', 'lime/local').slice(0, 9);
  const { hive, send } = await hiveWith(t, [card()], r.dir);
  send('a-done.json', { act: 'done', to: 'boss', subject: `${CARD} done`, body: `landed at ${unrelated}` });
  await hive.routeSettled();
  assert.notEqual(hive.tasks().tasks.find((x) => x.id === CARD).merge, false);
  assert.ok(hive.logTail(100).some((e) => e.kind === 'done-refused-tests-ready'));
});
