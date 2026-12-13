'use strict';

/** Card 2271: the model pick and the start prompt read the same card. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { sessionCards, putPickedFirst, startPromptText } = loadTs('src/shared/dormantWake.ts');

const ledger = () => [
  { id: 'hard-splat', assignee: 'cha', status: 'todo', priority: 'high', createdAt: '2026-12-07T00:00:00Z', backloggedAt: '2026-12-07T01:00:00Z' },
  { id: 'asked', assignee: 'cha', status: 'todo', priority: 'high', createdAt: '2026-12-07T00:01:00Z', humanQA: [{ q: 'which?', askedAt: '2026-12-07T01:00:00Z' }] },
  { id: 'camp-code', assignee: 'cha', status: 'todo', priority: 'normal', createdAt: '2026-12-07T02:00:00Z' }
];

test('the card the pick was made for leads the start prompt', () => {
  const cards = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(putPickedFirst(cards, 'c').map((c) => c.id), ['c', 'a', 'b']);
  assert.deepEqual(putPickedFirst(cards, 'zzz').map((c) => c.id), ['a', 'b', 'c'], 'a gone card leaves the order alone');
  assert.deepEqual(putPickedFirst(cards, undefined).map((c) => c.id), ['a', 'b', 'c']);
});

test('the session card is the first card the start prompt names', () => {
  const tasks = ledger();
  const first = sessionCards('cha', tasks)[0];
  const text = startPromptText({
    isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'tj', inboxDir: 'i',
    tasks: sessionCards('cha', tasks).map((t) => ({ id: t.id, status: t.status, title: t.id })), messages: []
  });
  assert.match(text, new RegExp('Start with `' + first.id + '`'));
});

test('a live agent with no wakeable card has no session card', () => {
  assert.deepEqual(sessionCards('cha', [{ id: 'x', assignee: 'cha', status: 'todo', backloggedAt: 'z' }]), []);
});

test('the model pick, difficulty and step all read the session card', () => {
  const src = indexSource();
  const fn = (name) => { const i = src.indexOf('function ' + name); return src.slice(i, src.indexOf('\n}', i)); };
  for (const n of ['cardDifficulty', 'cardStep', 'forCardOf']) assert.doesNotMatch(fn(n), /openCards\(|nextOpenCard\(/, n + ' must read the session card');
  assert.match(src, /hive\.notePickedCard\(agentId, sessionCard\(agentId\)\?\.id\)/);
  assert.match(src, /nextCard: \(id\) => sessionCard\(id\)/);
});
