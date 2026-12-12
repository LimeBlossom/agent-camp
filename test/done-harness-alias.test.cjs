'use strict';

// A worker's done addressed to "harness" is the Boss's mail (BOSS_MAIL_ALIASES, routed to godId), so it must run the
// same card-done path as a done to "boss": the typed-tokens refusal, the auto-block park, and the same Boss mail.
// Card task-20261206105429-2080 (follow-up of 2066): the boss-target checks matched only boss/god/human.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { BOSS_MAIL_ALIASES, isBossMailTarget } = loadTs('src/main/bossMail.ts');
const { AUTO_BLOCK_NOTE } = loadTs('src/main/doneAutoBlock.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const T_SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'no change in wakes' };
const camp = (over = {}) => ({ id: 'camp-1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', brief: 'did it', steps: [{ title: 'work', kind: 'code' }], ...over });
const done = (to) => ({ act: 'done', to, subject: 'camp-1 done', body: 'sha abc' });

test('one source of truth: harness is a Boss alias and every Boss name is a Boss target', () => {
  assert.deepEqual([...BOSS_MAIL_ALIASES].sort(), ['boss', 'god', 'harness', 'human']);
  for (const to of ['human', 'god', 'boss', 'harness', 'god-1']) assert.equal(isBossMailTarget(to, 'god-1'), true, to);
  assert.equal(isBossMailTarget('w1', 'god-1'), false, 'a worker is not the Boss');
});

test('through the outbox: a done to harness with no tokens is refused, as a done to boss is', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-harness-refuse-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([camp()]);
  const out = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  fs.writeFileSync(path.join(out, 'a-done.json'), JSON.stringify(done('harness')));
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

test('through the outbox: a done to harness after tokens are patched takes the same park path as a done to boss', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-harness-ok-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([camp()]);
  const out = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  fs.writeFileSync(path.join(out, 'a-tokens.json'), JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'camp-1', tokens: T_SAME } }));
  fs.writeFileSync(path.join(out, 'b-done.json'), JSON.stringify(done('harness')));
  hive.routeOnce();
  const c = hive.tasks().tasks.find((x) => x.id === 'camp-1');
  assert.ok(c.review);
  assert.equal(c.notes, AUTO_BLOCK_NOTE);
  assert.equal(hive.inbox('w1').length, 0, 'no refusal mailed back');
  assert.ok(hive.inbox('god-1').some((m) => m.subject === 'camp-1 done'), 'the done reaches the Boss');
});
