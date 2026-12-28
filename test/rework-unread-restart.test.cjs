'use strict';

/**
 * Card task-20261224113539-lo7u6n: card 795, 12-24. The Boss's escalated rework landed while the worker's session was
 * mid-turn on the card. The queued fresh restart was dropped after 10 minutes (model-switch-failed 11:05:19) and the
 * session sent done at 11:26 without ever reading the rework.
 *
 * Contract: a send-back the worker's running session has not read stays on the card (reworkUnread) until that worker
 * spawns a fresh session. Until then its done is refused, and whenever it is between turns the restart is asked again.
 */

const { handledDones } = require('../test-support/done-mail.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-24T16:00:00Z';

async function floor(t, { card: extra = {}, live = ['w1'] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-unread-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const worker = { id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' };
  await hive.ensureAgent(worker);
  fs.writeFileSync(path.join(home, 'hive', 'projects.json'), JSON.stringify([{ name: 'Scratch', repo: null }]));
  const state = { atRest: false, restarting: false };
  const starts = [];
  hive.setLiveAgentSource(() => live);
  hive.setAgentAtRestSource(() => state.atRest);
  hive.setPoolOwnerRestartSource(() => state.restarting);
  hive.setFreshStartHook((agent, cardId, repick) => { starts.push([agent, cardId, repick === true]); });
  hive.writeTasks([{
    id: 'c', title: 'Card c', status: 'doing', dependsOn: [], priority: 'high', createdAt: NOW, project: 'Scratch',
    kind: 'research', assignee: 'w1', claimStartedAt: NOW, startedAt: NOW, brief: 'original brief', ...extra
  }]);
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c');
  let n = 0;
  const pass = async () => { hive.routeOnce(); await hive.flushWrites(); };
  const send = async (agent, msg) => {
    const outDir = path.join(home, 'hive', 'agents', agent, 'outbox');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'm' + n++ + '.json'), JSON.stringify(msg), 'utf8');
    await pass();
  };
  const rework = (more = { escalate: false }) => send('god-1', { to: 'w1', act: 'request', subject: 'send-back', body: 'fix the guard', rework: 'c', ...more });
  const done = () => send('w1', { to: 'god-1', act: 'done', cardId: 'c', subject: 'done c', body: 'finished' });
  const accepted = () => handledDones(hive).filter((m) => m.cardId === 'c').length;
  const refused = () => logText(hive).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'done-refused-rework-unread').length;
  const spawn = async (opts) => { await hive.ensureAgent(worker, opts); await hive.flushWrites(); };
  return { hive, card, rework, done, accepted, refused, spawn, pass, send, state, starts };
}

test('the done of a session that has not read the rework is refused', async (t) => {
  const f = await floor(t);
  await f.rework();
  await f.done();
  assert.equal(f.refused(), 1);
  assert.equal(f.accepted(), 0, 'the Boss does not get a done that misses the rework');
  const mail = f.hive.inbox('w1').find((m) => /Done refused on c/.test(m.subject));
  assert.match(String(mail?.body), /end your turn/i);
});

// Card task-20261222021033-589: finish_card writes its brief before its done, over the send-back list the rework
// appended there.
test("an old session's new brief is refused until a fresh session has read the send-back", async (t) => {
  const f = await floor(t);
  const brief = (text) => f.send('w1', { to: 'harness', act: 'task-patch', body: { id: 'c', brief: text } });
  await f.rework();
  await brief('old handoff: nothing left to do');
  assert.match(f.card().brief, /fix the guard/);
  assert.doesNotMatch(f.card().brief, /old handoff/);
  await f.spawn();
  await brief('fresh handoff');
  assert.equal(f.card().brief, 'fresh handoff');
});

// Card task-20261222021033-589: a done accepted here moved the card on, which cancelled the fresh start.
test('a refused done leaves the card todo with no review, and the fresh session still starts on the rework', async (t) => {
  const f = await floor(t);
  await f.rework();
  f.starts.length = 0; // the rework's own start attempt, made mid-turn
  await f.done();
  const card = f.card();
  assert.equal(card.status, 'todo');
  assert.equal(card.assignee, 'w1');
  assert.equal(card.review, undefined);
  assert.doesNotMatch(logText(f.hive), /"kind":"review-open"/);
  assert.match(String(card.brief), /fix the guard/);
  assert.match(String(card.notes), /fix the guard/, 'the fresh session reads the rework from the card');
  f.starts.length = 0;
  f.state.atRest = true;
  await f.pass();
  assert.deepEqual(f.starts, [['w1', 'c', false]], 'the refused done did not cancel the fresh start');
  await f.spawn();
  assert.equal(f.card().reworkUnread, undefined);
});

test('a done routed before the rework is accepted, and the rework still sends the card back', async (t) => {
  const f = await floor(t);
  await f.done();
  assert.equal(f.accepted(), 1);
  await f.rework();
  assert.equal(f.refused(), 0);
  assert.equal(f.card().status, 'todo');
});

test('a fresh session has read the rework, so its done is accepted', async (t) => {
  const f = await floor(t);
  await f.rework();
  await f.spawn();
  assert.equal(f.card().reworkUnread, undefined);
  await f.done();
  assert.equal(f.refused(), 0);
  assert.equal(f.accepted(), 1);
});

for (const [name, opts] of [['boot resume', { resumePrompt: 'carry on' }], ['plain --resume', { plainResume: true }]]) {
  test(`a ${name} continues the old conversation, so the rework stays unread`, async (t) => {
    const f = await floor(t);
    await f.rework();
    await f.spawn(opts);
    await f.done();
    assert.equal(f.refused(), 1);
  });
}

test('the dropped restart is asked again once the session is between turns, and not after it spawned', async (t) => {
  const f = await floor(t);
  await f.rework({ escalate: { reason: 'wrong approach' } });
  f.starts.length = 0;
  await f.pass();
  assert.deepEqual(f.starts, [], 'mid-turn: nothing is killed or queued again');
  f.state.atRest = true;
  await f.pass();
  assert.deepEqual(f.starts, [['w1', 'c', true]], 'between turns: restart on the escalated tier');
  await f.spawn();
  f.starts.length = 0;
  await f.pass();
  assert.deepEqual(f.starts, []);
});

test('a later plain rework keeps the earlier one\'s escalation for the re-asked restart', async (t) => {
  const f = await floor(t);
  await f.rework({ escalate: { reason: 'wrong approach' } });
  await f.rework();
  f.starts.length = 0;
  f.state.atRest = true;
  await f.pass();
  assert.deepEqual(f.starts, [['w1', 'c', true]]);
});

test('a rework that lands while the worker\'s restart is in flight is unread too', async (t) => {
  const live = ['w1'];
  const f = await floor(t, { live });
  live.length = 0;
  f.state.restarting = true;
  await f.rework();
  assert.equal(f.card().reworkUnread?.for, 'w1');
});

test('a rework to a dormant worker owes no restart: its wake is fresh', async (t) => {
  const f = await floor(t, { live: [] });
  await f.rework();
  assert.equal(f.card().reworkUnread, undefined);
});

test('a Boss task-patch back to todo under a running session is unread the same way', async (t) => {
  const f = await floor(t);
  await f.send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c', status: 'todo', notesAppend: 'boss: redo it' } });
  await f.done();
  assert.equal(f.refused(), 1);
});

// A pool card still in todo while its worker's session runs on it (restarted on an earlier send-back, not yet doing):
// the rework re-queues it, and the pool hands it back to the same worker.
for (const restarting of [false, true]) {
  test(`a re-queued todo pool card keeps the rework unread (restart in flight: ${restarting})`, async (t) => {
    const live = ['w1'];
    const f = await floor(t, { live, card: { assignment: 'pool', status: 'todo' } });
    if (restarting) {
      live.length = 0;
      f.state.restarting = true;
    }
    await f.rework();
    assert.equal(f.card().assignee, '', 'the send-back returned the card to the pool');
    f.hive.patchTask('c', { assignee: 'w1', claimStartedAt: NOW });
    await f.done();
    assert.equal(f.refused(), 1);
    assert.equal(f.accepted(), 0);
  });
}
