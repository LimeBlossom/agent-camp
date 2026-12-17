'use strict';

require('../test-support/fixture-identity.cjs');

/** Card 2476: a done held during a base check is not replayed into Boss review when the tests checkpoint restarts the worker to implement. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const GREEN_TEST = "require('node:test')('passes on the base', () => {});\n";
const RED_TEST = "const t = require('node:test'); const a = require('node:assert'); t('needs the fix', () => a.equal(require('../src/v.cjs')(), 2));\n";

function repo(testBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-done-'));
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

async function floor(t, testBody) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-held-done-'));
  const r = repo(testBody);
  t.after(() => { rmTree(home); rmTree(r.dir); });
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Creed', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'c1', title: 'Fix v', assignee: 'worker-1', status: 'doing', dependsOn: [], createdAt: '2026-12-06T00:00:00Z' }]);
  const root = path.join(home, 'hive');
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(root, 'agents', agent, 'outbox', Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  const ready = { branch: 'w', worktree: r.dir, head: r.head, then: 'implement', uncovered: [] };
  const readyMsg = { to: 'harness', act: 'task-patch', body: { id: 'c1', testsReady: ready } };
  const doneMsg = { to: 'god-1', act: 'done', subject: 'c1 done', body: 'finished' };
  const card1 = () => hive.tasks().tasks.find((c) => c.id === 'c1');
  const mailSubjects = (agent) => hive.inbox(agent).map((m) => m.subject);
  const bossDones = () => hive.inbox('god-1').filter((m) => m.act === 'done');
  // A routeOnce that finds a route already running defers its outbox to the next pass, so a check of the inboxes routes once more first.
  // Under a loaded parallel run one extra pass can still find the route busy, so pass until every outbox is empty.
  const outboxFiles = () => fs.readdirSync(path.join(root, 'agents')).flatMap((a) => { try { return fs.readdirSync(path.join(root, 'agents', a, 'outbox')).filter((n) => n.endsWith('.json')); } catch { return []; } });
  const drain = async () => {
    for (let i = 0; i < 100; i++) { await new Promise((res) => setTimeout(res, 20)); await hive.routeOnce(); if (outboxFiles().length === 0) break; }
  };
  return { hive, home, send, r, ready, readyMsg, doneMsg, card1, mailSubjects, bossDones, drain };
}


test('a held done is dropped, not replayed, when the checkpoint restarts the worker to implement', async (t) => {
  const f = await floor(t, RED_TEST);
  f.hive.setTestsReadyObserver(() => Promise.resolve({ fired: true }));
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  await f.hive.redOnBaseSettled();
  await f.drain();
  assert.equal(f.bossDones().length, 0, 'the done must not reach the Boss while the card restarts to implement');
  assert.equal(f.card1().status, 'doing', 'the card stays doing');
  assert.ok(f.hive.logTail(100).some((r) => r.kind === 'held-done-dropped-for-implement' && r.id === 'c1'), 'the drop is logged');
  assert.equal(f.mailSubjects('worker-1').filter((s) => /held done dropped/.test(s)).length, 0, 'no mail wakes the fresh implement session');
});

test('a held done still replays when the checkpoint did not fire (fix already in the head, all uncovered)', async (t) => {
  const f = await floor(t, RED_TEST);
  // fired:false means the checkpoint settled with no restart (the head holds the fix), which releases the done gate.
  f.hive.setTestsReadyObserver((_s, cardId) => { f.hive.settleTestsCheckpoint(cardId, 'no restart', 'no-restart'); return Promise.resolve({ fired: false }); });
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  await f.hive.redOnBaseSettled();
  await f.drain();
  assert.equal(f.bossDones().length, 1, 'the held done reaches the Boss');
});

test('a done sent after the implement restart is not held, so it routes as today', async (t) => {
  const f = await floor(t, RED_TEST);
  f.hive.setTestsReadyObserver((_s, cardId) => { f.hive.settleTestsCheckpoint(cardId, 'restart', 'restart'); return Promise.resolve({ fired: true }); });
  f.send('worker-1', f.readyMsg);
  await f.hive.redOnBaseSettled();
  // The implement session commits past the tests head before its done (a done at the tests head is refused by the tests-step gate).
  fs.writeFileSync(path.join(f.r.dir, 'src/extra.cjs'), 'module.exports = 3;\n');
  for (const a of [['add', '-A'], ['commit', '-q', '-m', 'implement']]) spawnSync('git', ['-C', f.r.dir, ...a]);
  await f.send('worker-1', f.doneMsg);
  await f.drain();
  assert.equal(f.bossDones().length, 1, 'a later done is not affected');
});

/** The real checkpoint, wired to this hive as index.ts wires it (no holdsFix: the fixture head also carries the fix). */
function realCheckpoint(f, restartResult = { ok: true, state: 'applied' }) {
  const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');
  const MODEL = { provider: 'claude', model: 'claude-opus-4-8' };
  const restarts = [];
  const cp = createTestsCheckpoint({
    agent: (id) => (id === 'worker-1' ? { id, name: 'Creed', isGod: false, role: 'Senior Software Developer', current: MODEL, walk: [MODEL], live: true } : null),
    card: (id) => f.hive.tasks().tasks.find((c) => c.id === id) ?? null,
    writeHandoff: async () => {},
    settle: (cardId, note, outcome, head) => f.hive.settleTestsCheckpoint(cardId, note, outcome, head),
    holdMail: () => {},
    releaseMail: () => {},
    tell: () => {},
    switcher: { freshRestart: async (id, reason) => { restarts.push({ id, reason }); return restartResult; } },
    ledger: () => {},
    turnsHeld: () => false
  });
  f.hive.setTestsReadyObserver((sender, cardId, ready) => cp.onSignal(sender, cardId, ready));
  return restarts;
}

test('with the real checkpoint, a held done at a then:"implement" testsReady is dropped and the restart proceeds', async (t) => {
  const f = await floor(t, RED_TEST);
  const restarts = realCheckpoint(f);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  await f.hive.redOnBaseSettled();
  await f.drain();
  assert.deepEqual(restarts, [{ id: 'worker-1', reason: 'checkpoint' }], 'the checkpoint restarts the worker to implement');
  assert.equal(f.bossDones().length, 0, 'the held done does not reach the Boss');
  assert.equal(f.card1().status, 'doing', 'the card stays doing');
  assert.ok(f.hive.logTail(100).some((r) => r.kind === 'held-done-dropped-for-implement' && r.id === 'c1'), 'the drop is logged');
});

test('with the real checkpoint, a done held after the implement restart still replays to the Boss', async (t) => {
  const f = await floor(t, RED_TEST);
  const restarts = realCheckpoint(f);
  f.send('worker-1', f.readyMsg);
  await f.hive.redOnBaseSettled();
  await f.drain();
  assert.equal(restarts.length, 1, 'the first testsReady restarts the worker to implement');
  // The implement session commits and declares its testsReady again.
  fs.writeFileSync(path.join(f.r.dir, 'src/extra.cjs'), 'module.exports = 3;\n');
  const g = (...a) => spawnSync('git', ['-C', f.r.dir, ...a], { encoding: 'utf8' }).stdout.trim();
  g('add', '-A'); g('commit', '-q', '-m', 'implement');
  const head = g('rev-parse', 'HEAD');
  // A new testsReady at a new head would legitimately re-fire the checkpoint (a settle is per head); the implement session's done follows without one.
  void head;
  // Its done comes from a later commit (a done at the testsReady head after the restart is refused by the tests-step gate) and is held during that base check.
  fs.writeFileSync(path.join(f.r.dir, 'src/extra.cjs'), 'module.exports = 4;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'implement more');
  f.send('worker-1', f.doneMsg);
  await f.hive.redOnBaseSettled();
  await f.drain();
  assert.equal(restarts.length, 1, 'the settled checkpoint does not restart the worker again');
  assert.equal(f.bossDones().length, 1, 'the held done replays to the Boss as today');
  assert.ok(!f.hive.logTail(100).some((r) => r.kind === 'held-done-dropped-for-implement'), 'nothing is dropped for implement');
});

test('an unrunnable base check also drops a held done when the checkpoint restarts to implement', async (t) => {
  const f = await floor(t, RED_TEST);
  f.hive.setRedOnBaseDeps({ run: () => Promise.reject(new Error('check blew up')) });
  f.hive.setTestsReadyObserver(() => Promise.resolve({ fired: true }));
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  await f.hive.redOnBaseSettled();
  await f.drain();
  assert.equal(f.bossDones().length, 0, 'the done must not reach the Boss while the card restarts to implement');
  assert.equal(f.card1().status, 'doing', 'the card stays doing');
  assert.ok(f.hive.logTail(100).some((r) => r.kind === 'held-done-dropped-for-implement' && r.id === 'c1'), 'the drop is logged');
});

test('with the real checkpoint, a failed implement restart does not drop the held done', async (t) => {
  const f = await floor(t, RED_TEST);
  const restarts = realCheckpoint(f, { ok: false, state: 'failed' });
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  await f.hive.redOnBaseSettled();
  await f.drain();
  assert.equal(restarts.length, 1, 'the checkpoint tried the restart');
  assert.ok(!f.hive.logTail(100).some((r) => r.kind === 'held-done-dropped-for-implement' && r.id === 'c1'), 'no restart happened, so the held done is not dropped for one');
  const workerHeard = f.hive.inbox('worker-1').some((m) => /c1|done/i.test(String(m.subject) + String(m.body)));
  assert.ok(f.bossDones().length === 1 || workerHeard, 'the held done reaches the Boss or its refusal reaches the live worker; it never vanishes');
});
