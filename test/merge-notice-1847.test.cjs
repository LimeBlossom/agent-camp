'use strict';

// Card 1847: the auto-merge notice to the Boss and the awaiting-merge rewrite. Red first.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const HEAD = 'abcdef0123456789abcdef0123456789abcdef01';
const TARGET = 'lime/local';

async function hiveWith(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-notice-1847-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(tasks.map((x) => ({ title: x.id, dependsOn: [], createdAt: '2026-12-05T00:00:00Z', project: 'PokeCamp', ...x })));
  return hive;
}
const notesOf = (hive, id) => hive.tasks().tasks.find((x) => x.id === id).notes;
const result = (extra = {}) => ({
  repo: '/r', branch: 'w1/x', head: HEAD, target: TARGET, testLine: 'ok', cardId: 'c1', ...extra
});

// ---- 3. markCardMerged: anchored awaiting line, only that line -----------------------------------------------

test('a card with no awaiting note is left untouched', async (t) => {
  const hive = await hiveWith(t, [{ id: 'c1', status: 'done', assignee: 'w1', notes: 'tests passing 10/10' }]);
  hive.markCardMerged('c1', HEAD, TARGET);
  assert.equal(notesOf(hive, 'c1'), 'tests passing 10/10');
});

test('a note that says it will merge later is not rewritten', async (t) => {
  const hive = await hiveWith(t, [{ id: 'c1', status: 'blocked', assignee: 'w1', notes: 'awaiting review, will merge later' }]);
  hive.markCardMerged('c1', HEAD, TARGET);
  assert.equal(notesOf(hive, 'c1'), 'awaiting review, will merge later');
});

test('in a multi-line note only the awaiting line changes', async (t) => {
  const hive = await hiveWith(t, [{ id: 'c1', status: 'blocked', assignee: 'w1',
    notes: 'tests passing 10/10\nawaiting boss merge (auto: done message)\nlater: check the rig' }]);
  hive.markCardMerged('c1', HEAD, TARGET);
  assert.equal(notesOf(hive, 'c1'), `tests passing 10/10\nmerged ${HEAD.slice(0, 8)} into ${TARGET}\nlater: check the rig`);
});

test('an awaiting boss merge note is rewritten at any status', async (t) => {
  const hive = await hiveWith(t, [{ id: 'c1', status: 'done', assignee: 'w1', notes: 'awaiting boss merge' }]);
  hive.markCardMerged('c1', HEAD, TARGET);
  assert.equal(notesOf(hive, 'c1'), `merged ${HEAD.slice(0, 8)} into ${TARGET}`);
});

// ---- 1. the notice to the Boss: none on the close path, true status text -------------------------------------

test('a merge on the close path sends the Boss no auto-merged notice', async (t) => {
  const hive = await hiveWith(t, [{ id: 'c1', status: 'doing', assignee: 'w1', notes: '' }]);
  hive.recordAutoMergeSuccess('w1', 'god', result(), true);
  const notices = hive.inbox('god').filter((m) => /auto-merged/i.test(m.subject ?? ''));
  assert.equal(notices.length, 0, 'the Boss is closing this card; no "stays blocked" notice');
});

test('a merge on the done path tells the Boss the status it really is, without a review claim', async (t) => {
  const hive = await hiveWith(t, [{ id: 'c1', status: 'blocked', assignee: 'w1', notes: 'awaiting boss merge' }]);
  hive.recordAutoMergeSuccess('w1', 'god', result(), false);
  const notice = hive.inbox('god').find((m) => /auto-merged/i.test(m.subject ?? ''));
  assert.ok(notice, 'the done path still tells the Boss');
  assert.doesNotMatch(notice.body, /review gate passed/, 'no review is claimed unless one ran');
  assert.match(notice.body, /stays blocked until you close it/, 'a blocked card says so');
});

test('the notice says the card stays blocked only when it is blocked', async (t) => {
  const hive = await hiveWith(t, [{ id: 'c1', status: 'done', assignee: 'w1', notes: '' }]);
  hive.recordAutoMergeSuccess('w1', 'god', result(), false);
  const notice = hive.inbox('god').find((m) => /auto-merged/i.test(m.subject ?? ''));
  assert.ok(notice);
  assert.doesNotMatch(notice.body, /stays blocked/, 'a card that is not blocked is not described as blocked');
});
