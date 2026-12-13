'use strict';

/**
 * Card 2279: Camp showed Charmander on Fable working the Chrome code card (high, doing, waiting on
 * Boss review) while its session worked 2101 (medium, doing), the card the model pick and start
 * prompt were made for. The tile, the panel header and the phone row now read the session's own
 * card, falling back to sessionCards()[0], with no second priority ordering.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { currentCard, cardTagsFor } = loadTs('src/shared/agentCurrentCard.ts');
const { sessionCards } = loadTs('src/shared/dormantWake.ts');
const { phoneSnapshot } = loadTs('src/main/phone.ts');

const CHAR = 'charmander-mv1d931e';
const CHROME = 'camp-chrome-under-code-mode';
const SPLAT = 'task-20261206172210-2101';

const ledger = ({ review = false } = {}) => [
  { id: CHROME, title: 'Hive agents lose Claude in Chrome under Code Mode', nickname: 'Chrome in Code Mode', status: 'doing', assignee: CHAR, priority: 'high', createdAt: '2026-12-07T10:00:00Z', ...(review ? { review: { head: 'abc', requestedAt: '2026-12-07T17:14:45Z' } } : {}) },
  { id: SPLAT, title: 'Rusty Crowbar splat', nickname: 'Crowbar splat', status: 'doing', assignee: CHAR, priority: 'medium', createdAt: '2026-12-06T17:22:10Z' }
];

function phoneRow(tasks, status, sessionCard) {
  const s = phoneSnapshot({
    token: () => 't', state: () => ({ agents: [{ id: CHAR, name: 'Charmander', status }], restorableAgents: [] }),
    tasks: () => ({ tasks }), patchTask: () => false, sendToGod: () => {}, enqueue: () => false, sdk: () => null,
    sessionCard: () => sessionCard
  }, 'build');
  return s.agents.find((a) => a.id === CHAR);
}

test('a session started on the medium doing card shows it over a high doing card, working or idle', () => {
  const tasks = ledger();
  for (const working of [true, false]) {
    const c = currentCard(tasks, CHAR, { working, sessionCardId: SPLAT });
    assert.equal(c.id, SPLAT, `working=${working}`);
    assert.equal(c.more, 1, 'the other doing card is counted');
  }
  for (const status of ['working', 'idle']) {
    const tag = cardTagsFor(tasks, [{ id: CHAR, status, sessionCardId: SPLAT }])[CHAR];
    assert.deepEqual(tag, { ids: [SPLAT, CHROME], name: 'Crowbar splat' }, `strip tag, ${status}: shown card first so a click opens it`);
    assert.equal(phoneRow(tasks, status, SPLAT).card.id, SPLAT, `phone row, ${status}`);
  }
});

test('with no live session the shown card is the first session card: a doing card waiting on review is not it', () => {
  const tasks = ledger({ review: true });
  assert.equal(sessionCards(CHAR, tasks)[0].id, SPLAT);
  assert.equal(currentCard(tasks, CHAR).id, SPLAT);
  assert.equal(currentCard(tasks, CHAR, { working: true }).id, SPLAT);
  assert.equal(cardTagsFor(tasks, [{ id: CHAR, status: 'idle' }])[CHAR].ids[0], SPLAT);
  assert.equal(phoneRow(tasks, 'working', undefined).card.id, SPLAT);
});

test('the shown card is sessionCards()[0] whenever no session card is held: one ordering, not two', () => {
  const ledgers = [
    ledger(),
    ledger({ review: true }),
    [
      { id: 'asked', status: 'doing', assignee: 'a', priority: 'high', humanQA: [{ q: 'which?', askedAt: '2026-12-07T00:00:00Z' }] },
      { id: 'shelved', status: 'doing', assignee: 'a', priority: 'high', backloggedAt: '2026-12-07T00:00:00Z' },
      { id: 'dep', status: 'todo', assignee: 'x' },
      { id: 'held', status: 'doing', assignee: 'a', priority: 'high', dependsOn: ['dep'] },
      { id: 'low', status: 'doing', assignee: 'a', priority: 'low', createdAt: '2026-12-07T00:00:00Z' },
      { id: 'mid', status: 'doing', assignee: 'a', priority: 'medium', createdAt: '2026-12-07T01:00:00Z' }
    ]
  ];
  for (const tasks of ledgers) {
    const agent = tasks[0].assignee;
    const first = sessionCards(agent, tasks)[0];
    assert.equal(currentCard(tasks, agent, { working: true }).id, first.id);
    assert.equal(currentCard(tasks, agent).id, first.id);
  }
});

test('a session card the agent no longer holds open falls back to the first session card', () => {
  const tasks = ledger();
  tasks[1].status = 'done';
  assert.equal(currentCard(tasks, CHAR, { working: true, sessionCardId: SPLAT }).id, CHROME);
  tasks[1].status = 'doing';
  tasks[1].assignee = 'someone-else';
  assert.equal(currentCard(tasks, CHAR, { sessionCardId: SPLAT }).id, CHROME);
});

test('a working agent whose only card waits on review shows it as blocked, still running', () => {
  const tasks = [ledger({ review: true })[0]];
  const c = currentCard(tasks, CHAR, { working: true });
  assert.equal(c.id, CHROME);
  assert.equal(c.blocked, true);
  assert.equal(currentCard(tasks, CHAR, { working: false }), null);
});

test('main feeds the floor only running sessions, and restarts name the session card', () => {
  const src = indexSource();
  const live = src.slice(src.indexOf('function liveSessionCard('), src.indexOf('function liveSessionCardMap('));
  assert.match(live, /ptyForAgent\(agentId\)\) return hive\.sessionCardOf\(agentId\)/, 'a terminal session card only while the terminal is live');
  assert.match(live, /agentSdkScheduler\.isRunning\(agentId\)/, 'an SDK wake card only while the wake runs');
  assert.match(src, /ipcMain\.handle\('hive:sessionCards', \(\) => liveSessionCardMap\(\)\)/);
  assert.match(src, /sessionCard: \(id\) => liveSessionCard\(id\)/, 'the phone reads the same map');
  const restart = src.slice(src.indexOf('currentCard: (id) =>', src.indexOf('createAgentRestarter({')));
  assert.match(restart.slice(0, 200), /sessionCard\(id\)/, 'a restart names the card the fresh start prompt leads with');
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '../src/shared/agentCurrentCard.ts'), 'utf8'), /priorityRank/, 'no second priority sort in the floor pick');
});
