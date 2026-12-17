'use strict';

/** Card task-20261213-3390-views: the Blocked header, the phone summary and the worker reply, read from cards the real
 *  hand-off writer produced (autoBlockOnDone), never raw tasks.json writes. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { awaitingCloseCounts, awaitingCloseHeader, awaitingCloseSummary } = loadTs('src/shared/awaitingClose.ts');
const { phoneSnapshot } = loadTs('src/main/phone.ts');
const { boot } = require('../test-support/phone-page-mock.cjs');

/** Runs the real phone page script on the real snapshot and returns the summary line the Tasks tab shows. */
async function pageSummary(hive) {
  const snap = phoneSnapshot({ state: () => null, tasks: () => hive.tasks() }, 'test');
  const page = await boot([{ ...snap, live: true }]);
  page.tab('tasks');
  const line = page.main.all((n) => n.tagName === 'P' && /^Awaiting close/.test(n.textContent))[0];
  return { snap, text: line ? line.textContent : null };
}

const T0 = '2026-12-09T10:00:00.000Z';
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no extra turns' };
const card = (id, extra = {}) => ({ id, title: 'Card ' + id, status: 'doing', dependsOn: [], priority: 'high', createdAt: T0, updatedAt: T0, project: 'PokeCamp', kind: 'code', assignee: 'w1', startedAt: T0, tokens: TOKENS, brief: 'Fix.', assignment: 'pool', claimId: 'cl-' + id, claimedAt: T0, claimStartedAt: T0, ...extra });

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-views-3390-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  for (const id of ['w1', 'w2']) await hive.ensureAgent({ id, name: id, provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => ['w1', 'w2']);
  hive.setAgentIdleSource(() => true);
  hive.writeTasks([card('a'), card('b', { assignee: 'w2' }), card('free', { assignee: 'w2', assignment: undefined, claimId: undefined })]);
  const done = (from, id) => hive.autoBlockOnDone(from, { id: 'd-' + id, from, to: 'god-1', act: 'done', subject: id + ' done', body: 'Done.', cardId: id, timestamp: new Date().toISOString() });
  return { hive, done };
}

test('header: two handed-off cards, one over a day old, read "2 awaiting close (1 stale)"', async (t) => {
  const f = await floor(t);
  f.done('w1', 'a'); f.done('w2', 'b');
  const cards = f.hive.tasks().tasks.map((c) => (c.id === 'a' ? { ...c, handedOff: { at: T0, by: 'w1' } } : c));
  const counts = awaitingCloseCounts(cards, Date.now() + 1000);
  assert.equal(awaitingCloseHeader(counts), '2 awaiting close (1 stale)');
  const fresh = awaitingCloseCounts(f.hive.tasks().tasks, Date.now());
  assert.equal(awaitingCloseHeader(fresh), '2 awaiting close');
  assert.equal(awaitingCloseHeader({ awaiting: 0, stale: 0 }), '');
});

test('phone: the snapshot carries the count and the page renders "Awaiting close N"', async (t) => {
  const f = await floor(t);
  f.done('w1', 'a');
  const { snap, text } = await pageSummary(f.hive);
  assert.equal(snap.taskOptions.awaitingClose.awaiting, 1);
  assert.equal(text, awaitingCloseSummary(snap.taskOptions.awaitingClose));
  assert.equal(text, 'Awaiting close 1');
});

test('reply: a worker doing patch on a handed-off card stays todo and the reply says what it waits on', async (t) => {
  const f = await floor(t);
  // Card 3523 releases the assignee on hand-off; a small batch's shared claim keeps it, so only that worker can still patch.
  f.hive.writeTasks(f.hive.tasks().tasks.map((c) => (c.id === 'a' ? { ...c, claimId: 'cl-batch' } : c)).concat(card('a2', { status: 'todo', claimId: 'cl-batch' })));
  f.done('w1', 'a');
  const out = f.hive.applyTaskMessage('w1', 'task-patch', { id: 'a', status: 'doing' });
  assert.equal(out.ok, true);
  assert.equal(f.hive.tasks().tasks.find((c) => c.id === 'a').status, 'todo');
  assert.match(out.note, /^stays todo: waits on /);
});

test('backlogged handed-off card counts 0 on the header and the phone', async (t) => {
  const f = await floor(t);
  f.done('w1', 'a');
  const shelved = f.hive.tasks().tasks.map((c) => (c.id === 'a' ? { ...c, backloggedAt: T0 } : c));
  assert.equal(awaitingCloseHeader(awaitingCloseCounts(shelved, Date.now())), '');
  f.hive.writeTasks(shelved);
  const { text } = await pageSummary(f.hive);
  assert.equal(text, 'Awaiting close 0');
});
