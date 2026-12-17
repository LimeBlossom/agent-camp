'use strict';

require('../test-support/fixture-identity.cjs');

/** Card 2050: the red-on-base check (card 2033) driven through HiveManager's own wiring. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { currentStep } = loadTs('src/shared/cardSteps.ts');

const GREEN_TEST = "require('node:test')('passes on the base', () => {});\n";
const RED_TEST = "const t = require('node:test'); const a = require('node:assert'); t('needs the fix', () => a.equal(require('../src/v.cjs')(), 2));\n";

function repo(testBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rob-hive-'));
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

async function floor(t, testBody, card = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rob-hive-'));
  const r = repo(testBody);
  t.after(() => { rmTree(home); rmTree(r.dir); });
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Creed', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'c1', title: 'Fix v', assignee: 'worker-1', status: 'doing', dependsOn: [], createdAt: '2026-12-06T00:00:00Z', ...card }]);
  const observed = [];
  hive.setTestsReadyObserver((sender, cardId, ready) => observed.push([sender, cardId, ready.head]));
  const root = path.join(home, 'hive');
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(root, 'agents', agent, 'outbox', Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  const ready = { branch: 'w', worktree: r.dir, head: r.head, then: 'implement', uncovered: [] };
  const readyMsg = { to: 'harness', act: 'task-patch', body: { id: 'c1', testsReady: ready } };
  const card1 = () => hive.tasks().tasks.find((c) => c.id === 'c1');
  // Card task-20261213-done-gate-tests-step: a done at the testsReady head waits for the checkpoint, whose observer is a
  // stub here, so settle it as the real one does for a head that holds the fix.
  const settleFixInHead = async () => { hive.settleTestsCheckpoint('c1', 'Checkpoint: head already holds the fix.', 'no-restart'); await hive.routeSettled(); };
  const mailSubjects = (agent) => hive.inbox(agent).map((m) => m.subject);
  return { hive, send, r, ready, readyMsg, card1, observed, mailSubjects, settleFixInHead };
}

test('a worker testsReady whose tests pass on the base clears testsReady, mails the worker and never starts the checkpoint', async (t) => {
  const f = await floor(t, GREEN_TEST);
  f.send('worker-1', f.readyMsg);
  assert.ok(f.card1().testsReady, 'accepted at once; the base run is asynchronous');
  assert.equal(f.observed.length, 0, 'the checkpoint waits for the base verdict');
  await f.hive.redOnBaseSettled();
  assert.ok(!f.card1().testsReady, 'testsReady cleared');
  assert.equal(currentStep(f.card1()).tests, true, 'the card is back on its tests step');
  assert.equal(f.observed.length, 0, 'no implement session was started');
  assert.equal(f.card1().testsCheckpoint, undefined, 'the checkpoint is not recorded as done');
  assert.ok(f.mailSubjects('worker-1').some((s) => /testsReady refused on c1/.test(s)));
});

test('a red run keeps testsReady, starts the checkpoint once and mails nothing', async (t) => {
  const f = await floor(t, RED_TEST);
  f.send('worker-1', f.readyMsg);
  await f.hive.redOnBaseSettled();
  assert.equal(f.card1().testsReady.head, f.r.head);
  assert.deepEqual(f.observed, [['worker-1', 'c1', f.r.head]]);
  assert.ok(!f.mailSubjects('worker-1').some((s) => /refused/.test(s)));
});

test('a Boss testsReady is not checked: the observer fires at once and the card is unchanged', async (t) => {
  const f = await floor(t, GREEN_TEST);
  f.send('god-1', f.readyMsg);
  await f.hive.redOnBaseSettled();
  assert.equal(f.card1().testsReady.head, f.r.head);
  assert.equal(f.observed.length, 1);
  assert.equal(f.mailSubjects('worker-1').length, 0);
});

test('a card that went done, or whose testsReady head moved, before the verdict is left alone and starts no checkpoint', async (t) => {
  for (const move of [(f) => f.hive.patchTask('c1', { status: 'done' }), (f) => f.hive.patchTask('c1', { testsReady: { ...f.ready, head: 'f'.repeat(40), declaredAt: 'x' } })]) {
    const f = await floor(t, GREEN_TEST);
    f.send('worker-1', f.readyMsg);
    move(f);
    // The settled check lifts the card's harness-check wait (card 2504) and changes nothing else.
    const withoutWait = (c) => { const { baseCheck: _wait, ...rest } = c; return JSON.stringify(rest); };
    const before = withoutWait(f.card1());
    await f.hive.redOnBaseSettled();
    assert.equal(f.card1().baseCheck, undefined);
    assert.equal(withoutWait(f.card1()), before);
    assert.equal(f.observed.length, 0);
    assert.deepEqual(f.mailSubjects('worker-1'), ['Base check running on c1; a fresh session follows']);
  }
});

test('a stepDone sent while the base run is pending is refused, so the reopen never strands a stepsDone entry', async (t) => {
  const steps = [{ title: 'tests', kind: 'code' }, { title: 'build', kind: 'code' }, { title: 'polish', kind: 'code' }];
  const f = await floor(t, GREEN_TEST, { steps });
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'c1', stepDone: { step: 2, summary: 'built' } } });
  assert.equal(f.card1().stepsDone, undefined, 'the stepDone was refused');
  assert.ok(f.mailSubjects('worker-1').some((s) => /base/.test(s)), 'the worker is told why');
  await f.hive.redOnBaseSettled();
  assert.ok(!f.card1().testsReady);
  assert.equal(currentStep(f.card1()).number, 1);
  f.send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'c1', stepDone: { step: 2, summary: 'built' } } });
  assert.equal(f.card1().stepsDone, undefined, 'still refused: step 1 is the current step again');
});

test('a done message sent while the base run is pending is refused back to the worker and not routed', async (t) => {
  const f = await floor(t, GREEN_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', { to: 'god-1', act: 'done', subject: 'c1 done', body: 'finished' });
  assert.equal(f.hive.inbox('god-1').filter((m) => m.act === 'done').length, 0);
  assert.ok(f.mailSubjects('worker-1').some((s) => /Done held on c1/.test(s)));
  await f.hive.redOnBaseSettled();
});

const RE_SEND_SUBJECT = /base check passed on c1: re-send done/;

test('a done refused during a red base check is applied once the check settles red, with no re-send (card 2090)', async (t) => {
  const f = await floor(t, RED_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', { to: 'god-1', act: 'done', subject: 'c1 done', body: 'finished' });
  assert.equal(f.hive.inbox('god-1').filter((m) => m.act === 'done').length, 0, 'the done is held while the check runs');
  assert.equal(f.mailSubjects('worker-1').filter((s) => RE_SEND_SUBJECT.test(s)).length, 0, 'no re-send mail while the check runs');
  await f.hive.redOnBaseSettled();
  await f.settleFixInHead();
  assert.equal(f.hive.inbox('god-1').filter((m) => m.act === 'done').length, 1, 'the held done reaches the Boss once red settles');
  assert.equal(f.mailSubjects('worker-1').filter((s) => RE_SEND_SUBJECT.test(s)).length, 0, 'no re-send mail once red settles');
  // A held done re-arms the checkpoint once; the real observer dedupes an in-flight card+head signal (testsCheckpoint.observe).
  assert.deepEqual([...new Set(f.observed.map((o) => JSON.stringify(o)))].map((o) => JSON.parse(o)), [['worker-1', 'c1', f.r.head]], 'the checkpoint still starts');
});

test('a done refused during a green base check is answered by the refusal mail, not the re-send mail (card 2090)', async (t) => {
  const f = await floor(t, GREEN_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', { to: 'god-1', act: 'done', subject: 'c1 done', body: 'finished' });
  await f.hive.redOnBaseSettled();
  assert.ok(f.mailSubjects('worker-1').some((s) => /testsReady refused on c1/.test(s)));
  assert.equal(f.mailSubjects('worker-1').filter((s) => RE_SEND_SUBJECT.test(s)).length, 0);
});

test('the done refusal during the hold says what the worker receives once the check settles (card 2090)', async (t) => {
  const f = await floor(t, RED_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', { to: 'god-1', act: 'done', subject: 'c1 done', body: 'finished' });
  const refusal = f.hive.inbox('worker-1').find((m) => /Done held on c1/.test(m.subject));
  assert.ok(refusal, 'the refusal mail arrived');
  assert.match(refusal.body, /held, not lost/, 'the refusal says the done is held');
  assert.match(refusal.body, /testsReady refused on c1/, 'the refusal names the green-case mail');
  assert.doesNotMatch(refusal.body, /re-send/, 'the re-send mail is gone');
});

test('card 2504: the pending base check is a harness-check wait, lifted before the checkpoint reads the card', async (t) => {
  const { cardColumn } = loadTs('src/shared/waitingOn.ts');
  const f = await floor(t, RED_TEST);
  const seenAtCheckpoint = [];
  f.hive.setTestsReadyObserver(() => seenAtCheckpoint.push(f.card1().baseCheck));
  f.send('worker-1', f.readyMsg);
  assert.equal(f.card1().baseCheck.by, 'worker-1');
  assert.equal(cardColumn(f.card1(), [f.card1()]), 'blocked');
  assert.deepEqual(f.mailSubjects('worker-1'), ['Base check running on c1; a fresh session follows']);
  await f.hive.redOnBaseSettled();
  assert.deepEqual(seenAtCheckpoint, [undefined]);
  assert.equal(cardColumn(f.card1(), [f.card1()]), 'doing');
});

test('card 2504: a baseCheck left by the last Camp run is cleared at start', async (t) => {
  const f = await floor(t, GREEN_TEST, { baseCheck: { by: 'worker-1', since: '2026-12-08T18:35:11-06:00' } });
  assert.deepEqual(f.hive.clearStaleBaseChecks(), ['c1']);
  assert.equal(f.card1().baseCheck, undefined);
  assert.deepEqual(f.hive.clearStaleBaseChecks(), []);
});

test('a done sent again during the hold is held without a second mail, and one done reaches the Boss', async (t) => {
  const f = await floor(t, RED_TEST);
  f.send('worker-1', f.readyMsg);
  f.send('worker-1', { to: 'god-1', act: 'done', subject: 'c1 done', body: 'finished' });
  f.send('worker-1', { to: 'god-1', act: 'done', subject: 'c1 done', body: 'finished again' });
  const held = f.hive.inbox('worker-1').filter((m) => /Done held on c1/.test(m.subject));
  assert.equal(held.length, 1, 'one held mail for two dones');
  assert.doesNotMatch(held[0].body, /send this again/, 'the worker is not told to send again');
  assert.match(held[0].body, /send nothing more/);
  await f.hive.redOnBaseSettled();
  await f.settleFixInHead();
  assert.equal(f.hive.inbox('god-1').filter((m) => m.act === 'done').length, 1, 'one done reaches the Boss');
});
