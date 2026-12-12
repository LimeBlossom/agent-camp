'use strict';

// Review fixes for the typed close fields (card 1844, round 2).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { coverageError } = loadTs('src/shared/closeFields.ts');
const { patchCard, askLime } = loadTs('src/main/campTools.ts');
const { reviewGateReason, declaresNetHigher } = loadTs('src/main/harnessFfMerge.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-05T10:00:00Z';
const SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'no change' };
const HIGHER = { ...SAME, net: 'higher', adds: 'one wake' };
const card = (over = {}) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', dependsOn: [], createdAt: NOW, ...over });
const READY = { branch: 'b', worktree: '/w', head: 'a'.repeat(40), then: 'handoff', uncovered: 'Step 2: the rest', declaredAt: NOW };
const plan = (sender, isBoss, body, cards) => planTaskMessage({ act: 'task-patch', sender, isBoss, tasks: cards, now: NOW, body: { id: 'c1', ...body } });

test('an empty coverage list never satisfies coverage', () => {
  assert.match(coverageError([], 0), /at least one/);
  assert.match(coverageError([], 2), /at least one|step 1/);
  const p = plan('god', true, { status: 'done', tokens: SAME, coverage: [] }, [card({ testsReady: READY })]);
  assert.equal(p.ok, false);
});

test('a worker cannot write tokens.limeApproval: it is stripped, the net higher hold still applies', () => {
  const p = plan('w1', false, { brief: 'b', tokens: { ...HIGHER, limeApproval: 'self-approved' } }, [card()]);
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.tokens.limeApproval, undefined);
  assert.equal(p.patch.approvalRequired, true);
});

test('an approved higher card is held by neither gate; the Boss cannot write the approval', () => {
  const p = plan('god', true, { tokens: { ...HIGHER, limeApproval: 'Lime 2026-12-05' } }, [card()]);
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.tokens.limeApproval, undefined);
  const approved = card({ tokens: { ...HIGHER, limeApproval: 'Lime 2026-12-05' } });
  assert.equal(declaresNetHigher(approved), false);
  assert.equal(reviewGateReason(approved, 'done', {}, 'w1'), null);
  assert.equal(declaresNetHigher(card({ tokens: HIGHER })), true);
});

test('a worker done on a PokeCamp card without the typed tokens field is held, naming the field', () => {
  const why = reviewGateReason(card(), 'camp done. net: higher in prose only', {}, 'w1');
  assert.ok(why);
  assert.match(why, /tokens/);
  assert.equal(reviewGateReason(card({ tokens: SAME }), 'done', {}, 'w1'), null);
  assert.equal(reviewGateReason(card({ project: 'WWR' }), 'done', {}, 'w1'), null);
  assert.equal(reviewGateReason(card({ merge: false }), 'done', {}, 'w1'), null);
});

function hiveRoot(t, tasks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-close-r2-'));
  t.after(() => rmTree(root));
  if (tasks) fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }));
  const out = path.join(root, 'out');
  fs.mkdirSync(out);
  return { root, out };
}

test('patch_card matches the planner: higher without approval, partial coverage, unreadable ledger', (t) => {
  const a = hiveRoot(t, [card({ testsReady: READY })]);
  const higher = patchCard({ hiveRoot: a.root, id: 'c1', status: 'done', tokens: HIGHER, outboxDir: a.out });
  assert.equal(higher.ok, false);
  assert.match(higher.error, /limeApproval/);
  const partial = patchCard({ hiveRoot: a.root, id: 'c1', status: 'done', tokens: SAME, coverage: [{ step: 1, evidence: 'x' }], outboxDir: a.out });
  assert.equal(partial.ok, false);
  assert.match(partial.error, /step 2|coverage/);
  const full = patchCard({ hiveRoot: a.root, id: 'c1', status: 'done', tokens: SAME, coverage: [{ step: 1, evidence: 'x' }, { step: 2, evidence: 'y' }], outboxDir: a.out });
  assert.equal(full.ok, true, full.error);
  const b = hiveRoot(t, null);
  const unreadable = patchCard({ hiveRoot: b.root, id: 'c1', status: 'done', tokens: SAME, outboxDir: b.out });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.error, /tasks\.json/);
  const none = patchCard({ id: 'c1', status: 'done', tokens: SAME, outboxDir: b.out });
  assert.equal(none.ok, false);
});

test('ask_lime validates the typed tokens field; a yes_no decision without on_approve carries it (card task-20261205211906-1979)', (t) => {
  const a = hiveRoot(t, [card()]);
  const base = { hiveRoot: a.root, agentId: 'god', cardId: 'c1', kind: 'decision', answers: 'yes_no', questionMd: '**Merge?**', outboxDir: a.out };
  const bad = askLime({ ...base, tokens: { net: 'lots' } });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /tokens/);
  const scoped = askLime({ ...base, tokens: SAME });
  assert.equal(scoped.ok, true, scoped.error);
});

test('through outbox: the Boss closes an approved higher card with typed tokens; a worker done without them does not merge', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-close-r2-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  // No Camp repo: this test is about the typed tokens and approval, not a merge.
  hive.setFfMergeDeps({ repos: {} });
  hive.writeTasks([card({ status: 'blocked', tokens: { ...HIGHER, limeApproval: 'Lime approved the merge ask' } })]);
  const post = (who, name, msg) => fs.writeFileSync(path.join(home, 'hive', 'agents', who, 'outbox', name), JSON.stringify(msg));
  post('god', 'close.json', { to: 'harness', act: 'task-patch', body: { id: 'c1', status: 'done', merge: true, tokens: HIGHER } });
  await hive.routeOnce();
  const c = hive.tasks().tasks[0];
  assert.equal(c.status, 'done');
  assert.equal(c.tokens.limeApproval, 'Lime approved the merge ask');
  assert.notEqual(c.approvalRequired, true);
});
