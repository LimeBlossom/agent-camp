'use strict';

require('../test-support/fixture-identity.cjs');

/** Card task-20261206-held-done-autoaccept: a done refused during a base check is applied by the harness when the check settles, with no worker re-send. */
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
  // Card task-20261213-done-gate-tests-step: a done at the testsReady head waits for the checkpoint; settle it as the
  // real one does for a head that holds the fix (these commits carry tests and fix).
  hive.setTestsReadyObserver((_s, cardId) => hive.settleTestsCheckpoint(cardId, 'Checkpoint: head already holds the fix.', 'no-restart'));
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
  return { hive, home, send, r, ready, readyMsg, doneMsg, card1, mailSubjects, bossDones };
}

const RE_SEND = /re-send done/;

test('a done held during a red base check is applied by the harness once the check settles, with no worker re-send', async (t) => {
  const f = await floor(t, RED_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  assert.equal(f.bossDones().length, 0, 'the done is held while the check runs');
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDones().length, 1, 'the held done reaches the Boss without the worker sending it again');
  assert.equal(f.mailSubjects('worker-1').filter((s) => RE_SEND.test(s)).length, 0, 'no re-send mail asks the worker to act');
  assert.equal(f.card1().testsReady.head, f.r.head, 'the testsReady stays on the card');
});

test('a done held during a green base check is dropped, and the refusal mail says why', async (t) => {
  const f = await floor(t, GREEN_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDones().length, 0, 'the held done is not applied after a green check');
  assert.ok(f.mailSubjects('worker-1').some((s) => /testsReady refused on c1/.test(s)), 'the green verdict mail arrived');
  assert.equal(f.mailSubjects('worker-1').filter((s) => RE_SEND.test(s)).length, 0);
});

test('a done held during a red check is dropped with a mail when the card head changed while the check ran', async (t) => {
  const f = await floor(t, RED_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  f.hive.writeTasks([{ id: 'c1', title: 'Fix v', assignee: 'worker-1', status: 'doing', dependsOn: [], createdAt: '2026-12-06T00:00:00Z', testsReady: { ...f.ready, head: 'f'.repeat(40) } }]);
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDones().length, 0, 'a done for a changed testsReady is not applied');
  const drop = f.hive.inbox('worker-1').find((m) => /held done dropped on c1/.test(m.subject));
  assert.ok(drop, 'the worker is mailed the reason');
  assert.match(drop.body, /changed/, 'the reason names the changed testsReady');
});

test('a done held during a null verdict (no base to check against, the verdict path not the catch) is applied once the card still holds the same testsReady', async (t) => {
  const f = await floor(t, RED_TEST);
  // A checkout on branch w with no main or master: the base cannot be resolved, so the check cannot run.
  const orphan = fs.mkdtempSync(path.join(os.tmpdir(), 'held-done-orphan-'));
  t.after(() => rmTree(orphan));
  const og = (...a) => { const r = spawnSync('git', ['-C', orphan, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  og('init', '-q', '-b', 'w'); fs.writeFileSync(path.join(orphan, 'x.txt'), 'x\n'); og('add', '-A'); og('commit', '-q', '-m', 'only');
  f.send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'c1', testsReady: { ...f.ready, worktree: orphan, head: og('rev-parse', 'HEAD') } } });
  f.send('worker-1', f.doneMsg);
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDones().length, 1, 'an unrunnable check routes the held done as if it had just arrived');
  assert.equal(f.mailSubjects('worker-1').filter((s) => /base check did not finish|re-send/.test(s)).length, 0, 'no worker re-send mail');
});

const redOnBaseModule = loadTs('src/main/redOnBase.ts');
const heldFiles = (hive, cardId) => (hive.heldDones.get(cardId) ?? []);
const logKinds = (home) => {
  const p = path.join(home, 'hive', 'log.jsonl');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).kind) : [];
};

test('a green refusal whose reopen patch fails still drops the held done (never replays it)', async (t) => {
  const f = await floor(t, GREEN_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  f.hive.patchTask = () => false;
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDones().length, 0, 'a green verdict must not replay the held done when its reopen patch fails');
  assert.ok(f.mailSubjects('worker-1').some((s) => /held done dropped on c1/.test(s)), 'the worker is told the done was dropped');
});

test('a green refusal leaves the held done archived: nothing is moved back to the outbox', async (t) => {
  const f = await floor(t, GREEN_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  const [held] = heldFiles(f.hive, 'c1');
  f.hive.patchTask = () => false;
  await f.hive.redOnBaseSettled();
  assert.ok(fs.existsSync(held.archived), 'the done stays in .sent');
  assert.equal(fs.existsSync(held.full), false, 'the done is not put back in the outbox to be routed');
});

test('several dones held for one card: the Boss gets only the newest one', async (t) => {
  const f = await floor(t, RED_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', { ...f.doneMsg, body: 'first' });
  f.send('worker-1', { ...f.doneMsg, body: 'second' });
  assert.equal(heldFiles(f.hive, 'c1').length, 2, 'both dones are held');
  await f.hive.redOnBaseSettled();
  const dones = f.bossDones();
  assert.equal(dones.length, 1, 'one done reaches the Boss, not one per held done');
  assert.equal(dones[0].body, 'second', 'the newest held done is the one applied');
});

test('a card done by the time the check settles drops the held done and says the card is done', async (t) => {
  const f = await floor(t, RED_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  f.hive.writeTasks([{ id: 'c1', title: 'Fix v', assignee: 'worker-1', status: 'done', dependsOn: [], createdAt: '2026-12-06T00:00:00Z', testsReady: f.ready }]);
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDones().length, 0, 'a done card gets no held done');
  const drop = f.hive.inbox('worker-1').find((m) => /held done dropped on c1/.test(m.subject));
  assert.ok(drop, 'the worker is mailed the drop');
  assert.match(drop.body, /the card is done/);
});

test('a card deleted by the time the check settles drops the held done and says it is not on the board', async (t) => {
  const f = await floor(t, RED_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  f.hive.writeTasks([]);
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDones().length, 0, 'a deleted card gets no held done');
  const drop = f.hive.inbox('worker-1').find((m) => /held done dropped on c1/.test(m.subject));
  assert.ok(drop, 'the worker is mailed the drop');
  assert.match(drop.body, /not on the board/);
});

test('an unreadable ledger at settle is reported as unreadable, not as a missing card', async (t) => {
  const f = await floor(t, RED_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  fs.writeFileSync(path.join(f.home, 'hive', 'tasks.json'), '{ not json');
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDones().length, 0, 'an unreadable ledger applies nothing');
  const drop = f.hive.inbox('worker-1').find((m) => /held done dropped on c1/.test(m.subject));
  assert.ok(drop, 'the worker is mailed the drop');
  assert.match(drop.body, /could not be read/, 'the reason says the ledger could not be read');
  assert.doesNotMatch(drop.body, /not on the board/);
});

test('a held done whose archived file is gone does not stop the settle, and the failure is logged', async (t) => {
  const f = await floor(t, RED_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  fs.rmSync(heldFiles(f.hive, 'c1')[0].archived);
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDones().length, 0, 'nothing to apply once the file is gone');
  await f.hive.flushWrites();
  assert.ok(logKinds(f.home).includes('held-done-replay-failed'), 'the failed replay is logged');
});

test('a base check that throws reaches the catch path: the held done is applied while the card still holds its testsReady', async (t) => {
  const f = await floor(t, RED_TEST);
  const original = redOnBaseModule.redOnBase;
  redOnBaseModule.redOnBase = async () => { throw new Error('check crashed'); };
  t.after(() => { redOnBaseModule.redOnBase = original; });
  const errors = [];
  const consoleError = console.error;
  console.error = (...a) => { errors.push(a.map(String).join(' ')); };
  t.after(() => { console.error = consoleError; });
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', f.doneMsg);
  await f.hive.redOnBaseSettled();
  assert.ok(errors.some((e) => /red-on-base\] check failed/.test(e)), 'the throw reached the catch handler');
  assert.equal(f.bossDones().length, 1, 'the held done is applied as an unrunnable check would apply it');
});
