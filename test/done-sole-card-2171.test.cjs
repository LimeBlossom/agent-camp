'use strict';

// Card 2171: a done that names no card resolves to the sender's sole open card and is stamped with its typed cardId;
// an interactive session's start card resolves like an SDK wake card; two open cards and no name still refuse.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { resolveDoneCard } = loadTs('src/main/doneCard.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const card = (id, status, extra = {}) => ({ id, status, assignee: 'w1', title: 'T', steps: [{ title: 'work', kind: 'research' }], ...extra });
const unnamed = { act: 'done', to: 'boss', subject: 'finished' };

test('the only doing card is the done\'s card, via sole', () => {
  const r = resolveDoneCard('w1', unnamed, [card('a', 'doing'), card('b', 'done')], []);
  assert.equal(r.card?.id, 'a');
  assert.equal(r.via, 'sole');
});

test('with no doing card, the only todo card is the done\'s card', () => {
  const r = resolveDoneCard('w1', unnamed, [card('a', 'todo'), card('b', 'blocked')], []);
  assert.equal(r.card?.id, 'a');
  assert.equal(r.via, 'sole');
});

test('one doing and one todo card: the doing card is the sole one', () => {
  assert.equal(resolveDoneCard('w1', unnamed, [card('a', 'todo'), card('b', 'doing')], []).card?.id, 'b');
});

test('two open cards and nothing naming one refuse, and the refusal lists both', () => {
  const r = resolveDoneCard('w1', unnamed, [card('a', 'doing'), card('b', 'doing')], []);
  assert.equal(r.card, null);
  assert.match(r.reason, /a \(doing\), b \(doing\)/);
  assert.equal(resolveDoneCard('w1', unnamed, [card('a', 'todo'), card('b', 'todo')], []).card, null);
});

async function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-sole-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(tasks.map((c) => ({ dependsOn: [], createdAt: '2026-12-07T00:00:00Z', brief: 'did it', notes: '', ...c })));
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  const send = (msg) => fs.writeFileSync(path.join(outbox, Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg));
  return { hive, send };
}

test('through the outbox: the delivered done carries the sole card\'s typed cardId', async (t) => {
  const { hive, send } = await floor(t, [card('card-1', 'doing')]);
  send({ ...unnamed, body: 'all good' });
  hive.routeOnce();
  const got = hive.inbox('god-1').find((m) => m.act === 'done');
  assert.ok(got, 'the done reached the Boss');
  assert.equal(got.cardId, 'card-1');
});

test('through the outbox: an interactive session resolves a done to the card it was started on', async (t) => {
  const { hive, send } = await floor(t, [card('card-1', 'todo'), card('card-2', 'todo')]);
  hive.sessionCardIds.set('w1', 'card-2');
  send({ ...unnamed, body: 'all good' });
  hive.routeOnce();
  const got = hive.inbox('god-1').find((m) => m.act === 'done');
  assert.ok(got, 'the done reached the Boss');
  assert.equal(got.cardId, 'card-2');
  assert.equal(hive.inbox('w1').length, 0, 'no refusal mailed');
});

test('through the outbox: two open cards and no start card refuse the done', async (t) => {
  const { hive, send } = await floor(t, [card('card-1', 'todo'), card('card-2', 'todo')]);
  send(unnamed);
  hive.routeOnce();
  assert.equal(hive.inbox('god-1').filter((m) => m.act === 'done').length, 0);
  assert.match(hive.inbox('w1')[0].body, /card-1 \(todo\), card-2 \(todo\)/);
});
