'use strict';

// A worker's done on a PokeCamp card whose card has no valid typed tokens is refused back to the
// worker at once (with the exact task-patch shape). The card is not parked awaiting merge and the
// Boss is not mailed (task-20261205115833-1883).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { doneTokensRefusal } = loadTs('src/main/doneTokens.ts');
const { TOKENS_SHAPE } = loadTs('src/shared/closeFields.ts');
const { AUTO_BLOCK_NOTE } = loadTs('src/main/doneAutoBlock.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const boss = (to) => to === 'boss' || to === 'god';
const T_SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'no change in wakes' };
const camp = (over = {}) => ({ id: 'camp-1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', brief: 'did it', steps: [{ title: 'work', kind: 'code' }], ...over });
const done = (over = {}) => ({ act: 'done', to: 'boss', subject: 'camp-1 done', body: 'sha abc', ...over });

test('a PokeCamp done with no tokens on the card is refused, with the exact task-patch shape', () => {
  const r = doneTokensRefusal('w1', done(), [camp()], boss, []);
  assert.ok(r, 'refusal expected');
  assert.equal(r.id, 'camp-1');
  assert.match(r.reason, /patch_my_card \{"id":"camp-1","tokens":/);
  assert.ok(r.reason.includes(TOKENS_SHAPE), 'the TOKENS_SHAPE text is in the refusal');
  assert.match(r.reason, /Refused because: tokens must be an object/);
});

test('a PokeCamp done whose card carries an invalid tokens field is refused too', () => {
  const r = doneTokensRefusal('w1', done(), [camp({ tokens: { net: 'same' } })], boss, []);
  assert.ok(r, 'refusal expected');
  assert.match(r.reason, /tokens\.adds must be non-empty text/);
});

test('a PokeCamp done after the typed tokens are on the card is not refused', () => {
  assert.equal(doneTokensRefusal('w1', done(), [camp({ tokens: T_SAME })], boss, []), undefined);
});

test('no refusal for other projects, merge false, done cards, other recipients, or ambiguous names', () => {
  assert.equal(doneTokensRefusal('w1', done(), [camp({ project: 'WWR' })], boss, []), undefined, 'not PokeCamp');
  assert.equal(doneTokensRefusal('w1', done(), [camp({ merge: false })], boss, []), undefined, 'dropped card');
  assert.equal(doneTokensRefusal('w1', done(), [camp({ status: 'done' })], boss, []), undefined, 'already done');
  assert.equal(doneTokensRefusal('w1', done({ to: 'w2' }), [camp()], boss, []), undefined, 'not to the Boss');
  assert.equal(doneTokensRefusal('w1', done({ act: 'inform' }), [camp()], boss, []), undefined, 'not a done');
  assert.equal(doneTokensRefusal('w1', done({ subject: 'x', body: '' }), [camp({ id: 'a' }), camp({ id: 'b' })], boss, []), undefined, 'two open cards, none named: unresolved, left to the existing path');
});

test('through the outbox: a done with no tokens is refused to the worker, the Boss is not mailed, nothing is parked', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-tokens-refuse-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([camp()]);
  const out = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  fs.writeFileSync(path.join(out, 'a-done.json'), JSON.stringify(done()));
  hive.routeOnce();
  const c = hive.tasks().tasks.find((x) => x.id === 'camp-1');
  assert.equal(c.status, 'doing', 'not set awaiting merge');
  assert.notEqual(c.notes, AUTO_BLOCK_NOTE);
  assert.equal(hive.inbox('god-1').length, 0, 'the Boss is not mailed');
  const back = hive.inbox('w1');
  assert.equal(back.length, 1, 'the worker is told at once');
  assert.match(back[0].body, /"tokens":/);
  assert.ok(hive.logTail(100).some((e) => e.kind === 'done-refused-tokens' && e.id === 'camp-1'));
});

test('through the outbox: typed tokens patched in the same batch take the normal done path', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-tokens-ok-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([camp()]);
  const out = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  fs.writeFileSync(path.join(out, 'a-tokens.json'), JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'camp-1', tokens: T_SAME } }));
  fs.writeFileSync(path.join(out, 'b-done.json'), JSON.stringify(done()));
  hive.routeOnce();
  const c = hive.tasks().tasks.find((x) => x.id === 'camp-1');
  assert.ok(c.review);
  assert.equal(c.notes, AUTO_BLOCK_NOTE);
  assert.equal(hive.inbox('w1').length, 0, 'no refusal mailed back');
  assert.ok(hive.inbox('god-1').some((m) => m.subject === 'camp-1 done'), 'the done reaches the Boss');
});

test('a passed review that carries valid tokens is a token source: its done is not refused', () => {
  const reviewed = camp({ reviewPassed: { repo: '/r', worktree: '/w', branch: 'b', target: 'lime/local', head: 'abc', tokens: T_SAME } });
  assert.equal(doneTokensRefusal('w1', done(), [reviewed], boss, []), undefined);
  const badReview = camp({ reviewPassed: { repo: '/r', worktree: '/w', branch: 'b', target: 'lime/local', head: 'abc', tokens: { net: 'same' } } });
  assert.ok(doneTokensRefusal('w1', done(), [badReview], boss, []), 'an invalid reviewed tokens field does not count');
});
