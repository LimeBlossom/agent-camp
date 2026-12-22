'use strict';

require('../test-support/fixture-identity.cjs');

// Card task-20261205185949-1963 (1908 merge review): a testsReady and its done in one outbox batch are not refused for
// a missing testsReady; a done sent while the red-on-base run is pending is held (card 2050), and once the verdict
// has settled the same done is accepted (the refused-then-recovered path). Driven through HiveManager's own wiring.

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

const CARD = 'code-1';
const RED_TEST = "const t = require('node:test'); const a = require('node:assert'); t('needs the fix', () => a.equal(require('../src/v.cjs')(), 2));\n";

/** A repo whose worker branch w1/code-1 carries a red test: the base returns 1, the fix returns 2. */
function redRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-tests-ready-batch-'));
  t.after(() => rmTree(dir));
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 1;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'w1/code-1');
  fs.writeFileSync(path.join(dir, 'test/new.test.cjs'), RED_TEST);
  g('add', '-A'); g('commit', '-q', '-m', 'red tests');
  return { dir, branch: 'w1/code-1', head: g('rev-parse', 'HEAD') };
}

const code = (over = {}) => ({ id: CARD, title: 'T', assignee: 'w1', status: 'doing', kind: 'code', brief: 'did it', notes: '', dependsOn: [], createdAt: '2026-12-06T00:00:00Z', ...over });
const done = (over = {}) => ({ act: 'done', to: 'boss', subject: `${CARD} done`, body: 'Implemented code-1 on branch w1/code-1.', ...over });

async function hiveWith(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-tests-ready-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(tasks);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  const send = (name, msg) => fs.writeFileSync(path.join(outbox, name), JSON.stringify(msg));
  return { hive, send };
}

const testsReadyPatch = (r) => ({
  to: 'harness', act: 'task-patch',
  body: { id: CARD, testsReady: { branch: r.branch, worktree: r.dir, head: r.head, then: 'implement', uncovered: [] } }
});

test('a testsReady and its done in one outbox batch: the done is not refused for a missing testsReady', async (t) => {
  const r = redRepo(t);
  const { hive, send } = await hiveWith(t, [code()]);
  send('a-testsready.json', testsReadyPatch(r));
  send('b-done.json', done());
  hive.routeOnce();
  assert.ok(hive.logTail(100).some((e) => e.kind === 'task-patch' && e.id === CARD), 'the testsReady was applied');
  assert.ok(!hive.logTail(100).some((e) => e.kind === 'done-refused-tests-ready'), 'testsReady was seen, so no tests-first refusal');
  assert.ok(!hive.inbox('w1').some((m) => /send testsReady first/.test(m.subject)), 'the worker is not told to send testsReady first');
});

test('through the outbox, an SDK wake: a done with no testsReady is refused to the worker via its wake card', async (t) => {
  const { hive, send } = await hiveWith(t, [code()]);
  hive.setWakeCardsOf((id) => (id === 'w1' ? [CARD] : []));
  send('a-done.json', done({ subject: 'finished' }));
  hive.routeOnce();
  assert.equal(hive.inbox('god-1').length, 0, 'the Boss is not mailed');
  const back = hive.inbox('w1');
  assert.equal(back.length, 1);
  assert.match(back[0].body, /testsReady/);
  assert.match(back[0].body, new RegExp(CARD));
  assert.ok(hive.logTail(100).some((e) => e.kind === 'done-refused-tests-ready' && e.id === CARD));
});

test('recovery: a refused done is accepted once testsReady is declared and its base verdict has settled', async (t) => {
  const r = redRepo(t);
  const { hive, send } = await hiveWith(t, [code()]);
  send('a-done.json', done());
  hive.routeOnce();
  assert.equal(hive.inbox('god-1').length, 0, 'refused, so the Boss has nothing yet');
  assert.match(hive.inbox('w1')[0].body, /testsReady/);
  send('b-testsready.json', testsReadyPatch(r));
  hive.routeOnce();
  await hive.redOnBaseSettled();
  // The checkpoint has settled: before that, a done at the tests-only head is refused (done-at-tests-step-no-review).
  hive.settleTestsCheckpoint(CARD, 'Checkpoint: implementing.', hive.tasks().tasks.find((x) => x.id === CARD).testsReady.head);
  send('c-done.json', done());
  await hive.routeSettled();
  const card = hive.tasks().tasks.find((x) => x.id === CARD);
  assert.ok(card.review, 'the resent done parks the card in boss-review');
  assert.match(card.notes, /merge review, then harness merge/);
  assert.ok(handledDones(hive).some((m) => m.from === 'w1'), 'the Boss got the accepted done');
});
