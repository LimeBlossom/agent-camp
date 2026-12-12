'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { askLime } = loadTs('src/main/campTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const Q = '**Which Wrenchwattle: Astra or Charmander?**';

async function floor(t, qa) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pick-answer-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', dependsOn: [], createdAt: '2026-11-27T00:00:00Z', humanQA: [{ q: Q, a: 'Astra R2 is best', answeredAt: 'x', ...qa }] }]);
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c');
  return { hive, card };
}

// 1. A boss-asked option question routes to the Boss only.

test('an answer to the Boss\'s option question goes to the Boss only: assignee not mailed, card not moved', async (t) => {
  const { hive, card } = await floor(t, { askedBy: 'god-1', answers: ['Astra', 'Charmander'] });
  assert.deepEqual(hive.routeHumanAnswer('c', Q, 'Astra R2 is best'), { assignee: null, boss: true });
  assert.equal(card().status, 'blocked', 'the card stays where the Boss left it');
  assert.equal(hive.inbox('w1').length, 0, 'the losing worker is not woken');
  const boss = hive.inbox('god-1');
  assert.equal(boss.length, 1);
  assert.match(boss[0].body, /Astra R2 is best/);
  assert.match(boss[0].body, /did not mail w1/);
});

// 2. Yes/no and worker-asked questions keep today's routing.

test('a yes/no question the Boss asked still unblocks the card and mails the assignee', async (t) => {
  const { hive, card } = await floor(t, { askedBy: 'god-1', answers: 'yes_no' });
  assert.deepEqual(hive.routeHumanAnswer('c', Q, 'yes'), { assignee: 'w1', boss: false });
  assert.equal(card().status, 'todo');
  assert.equal(hive.inbox('w1').length, 1);
});

test('an option question the worker asked still unblocks the card and mails the worker', async (t) => {
  const { hive, card } = await floor(t, { askedBy: 'w1', answers: ['Astra', 'Charmander'] });
  assert.deepEqual(hive.routeHumanAnswer('c', Q, 'Astra'), { assignee: 'w1', boss: false });
  assert.equal(card().status, 'todo');
  assert.equal(hive.inbox('w1').length, 1);
});

// Plumbing: ask_lime records the options, the ledger records who asked.

test('ask_lime sends its answers with the question, and the ledger stamps who asked', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pick-ask-'));
  t.after(() => rmTree(dir));
  const res = askLime({ hiveRoot: path.join(dir, 'hive'), agentId: 'god', cardId: 'c', outboxDir: dir, questionMd: Q, kind: 'decision', answers: ['Astra', 'Charmander'] });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.patchPayload.body.humanQAAppend.answers, ['Astra', 'Charmander']);
  const tasks = [{ id: 'c', title: 'Card', status: 'doing', assignee: 'w1', dependsOn: [] }];
  const plan = planTaskMessage({ act: 'task-patch', body: res.patchPayload.body, sender: 'god', isBoss: true, tasks, now: '2026-11-27T01:00:00Z' });
  assert.equal(plan.ok, true, plan.reason);
  const entry = plan.patch.humanQA.at(-1);
  assert.equal(entry.askedBy, 'god');
  assert.deepEqual(entry.answers, ['Astra', 'Charmander']);
});

test('humanQAAppend refuses answers that are neither yes_no nor two or more labels', () => {
  const tasks = [{ id: 'c', title: 'Card', status: 'doing', assignee: 'w1', dependsOn: [] }];
  for (const answers of ['maybe', ['only'], [1, 2]]) {
    const plan = planTaskMessage({ act: 'task-patch', body: { id: 'c', humanQAAppend: { q: Q, answers } }, sender: 'god', isBoss: true, tasks, now: 'x' });
    assert.equal(plan.ok, false, JSON.stringify(answers));
  }
});
