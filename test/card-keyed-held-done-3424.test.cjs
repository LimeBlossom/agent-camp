'use strict';

require('../test-support/fixture-identity.cjs');

/** Card task-20261210030356-3424: a done is held during a base check only when it is stamped with the card whose check is pending. A done for another card of the same sender is routed on, and the card's own held done is replayed once when the check settles. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const RED_TEST = "const t = require('node:test'); const a = require('node:assert'); t('needs the fix', () => a.equal(require('../src/v.cjs')(), 2));\n";

function repo(testBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-keyed-hold-'));
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 1;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'w');
  fs.writeFileSync(path.join(dir, 'test/new.test.cjs'), testBody);
  g('add', '-A'); g('commit', '-q', '-m', 'tests');
  const head = g('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 2;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'fix');
  return { dir, head };
}

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-card-keyed-'));
  const r = repo(RED_TEST);
  t.after(() => { rmTree(home); rmTree(r.dir); });
  const hive = new HiveManager(() => home);
  // Card task-20261213-done-gate-tests-step: a done at the testsReady head waits for the checkpoint; settle it as the
  // real one does for a head that holds the fix (these commits carry tests and fix).
  hive.setTestsReadyObserver((_s, cardId) => hive.settleTestsCheckpoint(cardId, 'Checkpoint: head already holds the fix.', 'no-restart'));
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Creed', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'worker-2', name: 'Dwight', provider: 'claude', cwd: home });
  const open = (id, assignee) => ({ id, title: 'Fix v ' + id, assignee, status: 'doing', dependsOn: [], createdAt: '2026-12-06T00:00:00Z' });
  hive.writeTasks([open('c1', 'worker-1'), { ...open('c2', 'worker-1'), merge: false }]);
  const root = path.join(home, 'hive');
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(root, 'agents', agent, 'outbox', Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  const ready = { branch: 'w', worktree: r.dir, head: r.head, then: 'implement', uncovered: [] };
  const readyMsg = { to: 'harness', act: 'task-patch', body: { id: 'c1', testsReady: ready } };
  const doneFor = (id) => ({ to: 'god-1', act: 'done', subject: id + ' done', cardId: id, body: 'finished' });
  const card = (id) => hive.tasks().tasks.find((c) => c.id === id);
  const mailSubjects = (agent) => hive.inbox(agent).map((m) => m.subject);
  const bossDonesFor = (id) => hive.inbox('god-1').filter((m) => m.act === 'done' && m.subject === id + ' done').length;
  return { hive, home, send, r, readyMsg, doneFor, card, mailSubjects, bossDonesFor };
}

test('T1: a done for another card of the same sender is not held by a pending base check on c1 and reaches the Boss at once', async (t) => {
  const f = await floor(t);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneFor('c2'));
  assert.equal(f.bossDonesFor('c2'), 1, 'c2 done routes while the c1 check is still pending');
  assert.ok(!f.mailSubjects('worker-1').some((s) => /Done held on c1/.test(s)), 'no "Done held on c1" mail for a done stamped c2');
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDonesFor('c2'), 1, 'c2 done is not replayed a second time at settle');
});

test('T2: the checkpoint settles fix-in-head with the card own done held: one done for c1 reaches the Boss, the foreign c2 done is not replayed under c1', async (t) => {
  const f = await floor(t);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneFor('c1'));
  f.send('worker-1', f.doneFor('c2'));
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDonesFor('c1'), 1, 'exactly one review-bound done for c1 after the settle');
  assert.equal(f.bossDonesFor('c2'), 1, 'the c2 done reached the Boss once, for c2');
  assert.equal(f.card('c1').testsReady.head, f.r.head, 'the testsReady stays on c1');
});

test('T5a: a held done whose card was reassigned while the check ran is dropped with one mail to the old sender, never replayed under the new owner', async (t) => {
  const f = await floor(t);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneFor('c1'));
  const moved = { ...f.card('c1'), assignee: 'worker-2' };
  f.hive.writeTasks([moved, f.card('c2')]);
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDonesFor('c1'), 0, 'the stale done is not replayed to the Boss');
  const reassigned = f.mailSubjects('worker-1').filter((s) => /held done dropped on c1: .*reassigned/.test(s));
  assert.equal(reassigned.length, 1, 'worker-1 gets exactly one "reassigned" drop mail');
  assert.equal(f.mailSubjects('worker-2').filter((s) => /held done dropped on c1/.test(s)).length, 0, 'the new owner gets no drop mail for the old sender done');
});

test('T1b: a done stamped for a card whose own check is pending is held under that card, and the mail names it', async (t) => {
  const f = await floor(t);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'c2', testsReady: { ...f.readyMsg.body.testsReady } } });
  f.send('worker-1', f.doneFor('c2'));
  assert.equal(f.bossDonesFor('c2'), 0, 'the c2 done is held while the c2 check runs');
  assert.ok(f.mailSubjects('worker-1').some((s) => /Done held on c2/.test(s)), 'the refusal names c2');
  assert.ok(!f.mailSubjects('worker-1').some((s) => /Done held on c1/.test(s)), 'no refusal names c1');
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDonesFor('c2'), 1, 'the c2 done is replayed once its own check settles red');
});

test('T8a: the newest held done fails to rename back, the older one is replayed, nothing is superseded', async (t) => {
  const f = await floor(t);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneFor('c1'));
  f.send('worker-1', f.doneFor('c1'));
  const held = f.hive.heldDones.get('c1');
  assert.equal(held.length, 2, 'both dones are held');
  fs.rmSync(held[1].archived);
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDonesFor('c1'), 1, 'the older done is replayed to the Boss');
  const log = f.hive.logTail(200);
  assert.ok(log.some((e) => e.kind === 'held-done-replay-failed' && e.id === 'c1'), 'the newest rename failure is logged');
  assert.ok(!log.some((e) => e.kind === 'held-done-superseded' && e.id === 'c1'), 'the older done is replayed, not superseded');
});

test('T8b: every held done fails to rename back, and the sender is mailed once to say the done could not be restored', async (t) => {
  const f = await floor(t);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneFor('c1'));
  f.send('worker-1', f.doneFor('c1'));
  for (const h of f.hive.heldDones.get('c1')) fs.rmSync(h.archived);
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDonesFor('c1'), 0, 'nothing reaches the Boss');
  const drops = f.mailSubjects('worker-1').filter((s) => /held done dropped on c1: .*could not be restored/.test(s));
  assert.equal(drops.length, 1, 'one drop mail names the restore failure');
});
