'use strict';

// Card task-20261214124335-871: the done/review handlers' floor I/O runs on a HiveStore, so a memory store stands in for the disk.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { memoryHive, ROOT } = require('../test-support/memory-hive.cjs');

const { memoryHiveStore } = loadTs('src/main/hiveSeams.ts');
const { writeReviewVerdicts, judgedFindingIds, scorecardFindingIds, findingIdsForCard } = loadTs('src/main/reviewVerdicts.ts');
const { readArchive, findCardById } = loadTs('src/shared/doneArchiveRead.ts');

test('review verdicts read and write through the store, never the disk', () => {
  const store = memoryHiveStore();
  const root = '/nonexistent-871-verdicts';
  store.writeText(root + '/merge-review-scorecard.json', JSON.stringify([{ id: 'f1', head: 'abcdef1', repo: 'r' }]));
  assert.deepEqual(scorecardFindingIds(root, store), ['f1']);
  assert.deepEqual(judgedFindingIds(root, store), new Set());
  writeReviewVerdicts(root, { f1: { verdict: 'fixed' } }, store);
  assert.deepEqual(judgedFindingIds(root, store), new Set(['f1']));
  assert.equal(store.exists(root + '/merge-review-verdicts.json.tmp'), false, 'the temp file was renamed over the verdicts file');
  assert.deepEqual(findingIdsForCard(root, { merges: [{ sha: 'abcdef1234', repo: 'r', target: 't' }] }, store), ['f1']);
  assert.deepEqual(findingIdsForCard('/nonexistent-871-empty', { merges: [{ sha: 'abcdef1234', repo: 'r', target: 't' }] }, store), []);
});

test('an unreadable verdicts file is never overwritten, through the store too', () => {
  const store = memoryHiveStore();
  store.writeText('/r871/merge-review-verdicts.json', '{ not json');
  assert.throws(() => writeReviewVerdicts('/r871', { f1: { verdict: 'fixed' } }, store), /unreadable/);
  assert.equal(store.readText('/r871/merge-review-verdicts.json'), '{ not json');
});

test('the archive reader takes a text reader, so a card ledger needs no files', () => {
  const files = new Map([['/h871/tasks.json', JSON.stringify({ tasks: [{ id: 'live', status: 'todo' }] })], ['/h871/tasks-archive.jsonl', '{"id":"old","status":"done"}\n']]);
  const rd = (p) => { if (!files.has(p)) throw new Error('ENOENT'); return files.get(p); };
  assert.deepEqual([...readArchive('/h871', rd).keys()], ['old']);
  assert.equal(findCardById('/h871', 'live', rd).status, 'todo');
  assert.equal(findCardById('/h871', 'old', rd).status, 'done');
  assert.equal(readArchive('/h871-none', rd).size, 0);
});

test('inbox listing, backlog and the stale wrap-up sweep run on the store', () => {
  const mh = memoryHive();
  const { hive, store } = mh;
  mh.agent('w1');
  const inbox = ROOT + '/agents/w1/inbox';
  assert.equal(hive.inboxBacklog('w1'), 0);
  store.writeText(inbox + '/m1.json', JSON.stringify({ id: 'm1', from: 'boss', to: 'w1', act: 'inform', subject: 's', body: 'b' }));
  assert.equal(hive.inboxBacklog('w1'), 1);
  assert.equal(hive.inbox('w1').length, 1);
  assert.equal(typeof hive.inboxOldestSecAgo('w1'), 'number');
  assert.deepEqual(hive.sweepAllInboxesStaleWrapup(), []);
  assert.equal(store.exists(inbox + '/m1.json'), true, 'a plain inform is not a stale wrap-up');
});

test('refusing a done parks the file in outbox/.sent through the store', () => {
  const mh = memoryHive();
  mh.send('w1', 'a-done.json', { to: 'boss', act: 'done', subject: 'nothing done', body: 'x' });
  mh.hive.routeOnce();
  assert.equal(mh.exists(ROOT + '/agents/w1/outbox/a-done.json'), false, 'the file left the outbox');
});
