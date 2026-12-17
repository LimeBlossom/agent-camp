'use strict';

// Card task-20261209111319-lo1v9w: ask_lime approve_answers marks option labels that approve the tokens cost (or the on_approve merge),
// so a decision answered with such a label approves like a bare "good".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { askLime } = loadTs('src/main/campTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-05T21:00:00Z';
const Q = '**Keep the video close gate at 107 characters?**';
const SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'no new turns' };
const HIGHER = { ...SAME, net: 'higher', adds: 'a wake per ask' };
const card = (over = {}) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', dependsOn: [], createdAt: NOW, ...over });

function hiveRoot(t, tasks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-tokens-yes-no-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }));
  const out = path.join(root, 'out');
  fs.mkdirSync(out);
  return { root, out };
}

test('ask_lime accepts tokens on a yes_no decision without on_approve and marks the ask', (t) => {
  const a = hiveRoot(t, [card()]);
  const r = askLime({ hiveRoot: a.root, agentId: 'god', cardId: 'c1', kind: 'decision', questionMd: Q, answers: 'yes_no', outboxDir: a.out, tokens: HIGHER });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.patchPayload.body.tokens, HIGHER);
  assert.equal(r.patchPayload.body.humanQAAppend.tokensAsk, true);
});

test('ask_lime still refuses tokens on a result, and on a decision that is not on a PokeCamp card', (t) => {
  const a = hiveRoot(t, [card()]);
  const res = askLime({ hiveRoot: a.root, agentId: 'god', cardId: 'c1', kind: 'result', label: 'check', questionMd: 'Shipped.', outboxDir: a.out, tokens: HIGHER });
  assert.equal(res.ok, false);
  const b = hiveRoot(t, [card({ project: 'WWR' })]);
  const other = askLime({ hiveRoot: b.root, agentId: 'god', cardId: 'c1', kind: 'decision', questionMd: Q, answers: 'yes_no', outboxDir: b.out, tokens: HIGHER });
  assert.equal(other.ok, false);
  assert.match(other.error, /PokeCamp/);
});
function setup(t, humanQA) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-tokens-floor-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  return hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true })
    .then(() => hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home }))
    .then(() => {
      hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', project: 'PokeCamp', dependsOn: [], createdAt: NOW, tokens: HIGHER, humanQA }]);
      const answer = (a, q = Q) => {
        hive.writeTasks(hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
          ...x, humanQA: x.humanQA.map((e) => (e.q === q && !e.a ? { ...e, a, answeredAt: new Date().toISOString() } : e))
        }));
        return hive.routeHumanAnswer('c', q, a);
      };
      return { get: () => hive.tasks().tasks.find((x) => x.id === 'c'), answer };
    });
}
const OPTS = ['Take A', 'Take B'];
const QO = '**Take A, or Take B?**';

test('ask_lime approve_answers stores the approving labels and keeps the options', (t) => {
  const a = hiveRoot(t, [card()]);
  const r = askLime({ hiveRoot: a.root, agentId: 'god', cardId: 'c1', kind: 'decision', questionMd: QO, answers: OPTS, approveAnswers: ['Take A'], outboxDir: a.out, tokens: HIGHER });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.patchPayload.body.humanQAAppend.approves, ['Take A']);
  assert.deepEqual(r.patchPayload.body.humanQAAppend.answers, OPTS);
});

test('ask_lime refuses approve_answers that are not offered, are yes_no, or have nothing to approve', (t) => {
  const a = hiveRoot(t, [card()]);
  const base = { hiveRoot: a.root, agentId: 'god', cardId: 'c1', kind: 'decision', questionMd: QO, outboxDir: a.out };
  assert.equal(askLime({ ...base, answers: OPTS, approveAnswers: ['Nope'], tokens: HIGHER }).ok, false);
  assert.equal(askLime({ ...base, answers: 'yes_no', approveAnswers: ['Yes'], tokens: HIGHER }).ok, false);
  assert.equal(askLime({ ...base, answers: OPTS, approveAnswers: ['Take A'] }).ok, false);
});

test('the task patch keeps approves and refuses labels outside answers', () => {
  const tasks = [card({ status: 'doing' })];
  const ok = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks, now: NOW, body: { id: 'c1', tokens: HIGHER, humanQAAppend: { q: QO, answers: OPTS, tokensAsk: true, approves: ['Take A'] } } });
  assert.equal(ok.ok, true, ok.reason);
  assert.deepEqual(ok.patch.humanQA[0].approves, ['Take A']);
  const bad = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks, now: NOW, body: { id: 'c1', tokens: HIGHER, humanQAAppend: { q: QO, answers: OPTS, tokensAsk: true, approves: ['Other'] } } });
  assert.equal(bad.ok, false);
});

test('Lime picking an approving label records tokens.limeApproval; the other label does not', async (t) => {
  const f = await setup(t, [{ q: QO, askedAt: NOW, answers: OPTS, tokensAsk: true, approves: ['Take A'] }]);
  f.answer('Take B', QO);
  assert.equal(f.get().tokens.limeApproval, undefined);
  const g = await setup(t, [{ q: QO, askedAt: NOW, answers: OPTS, tokensAsk: true, approves: ['Take A'] }]);
  g.answer('Take A', QO);
  assert.match(g.get().tokens.limeApproval, /^Lime approved/);
});

test('without approves a picked label approves nothing', async (t) => {
  const f = await setup(t, [{ q: QO, askedAt: NOW, answers: OPTS, tokensAsk: true }]);
  f.answer('Take A', QO);
  assert.equal(f.get().tokens.limeApproval, undefined);
});

// Review send-back: on_approve + approve_answers, and an approving label through routeHumanAnswer on a card with an approveAction.
function actionCard(t, approves) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-approve-merge-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  return hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true })
    .then(() => hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home }))
    .then(() => {
      const merged = [];
      hive.mergeApprovedCard = (task, action, a) => { merged.push(a); return { assignee: 'w1', boss: false }; };
      hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', project: 'PokeCamp', dependsOn: [], createdAt: NOW,
        approveAction: { q: QO, branch: 'w1/c', head: 'abc1234', target: 'main' },
        humanQA: [{ q: QO, askedAt: NOW, answers: OPTS, ...(approves ? { approves } : {}) }] }]);
      const answer = (a) => {
        hive.writeTasks(hive.tasks().tasks.map((x) => ({ ...x, humanQA: x.humanQA.map((e) => (e.q === QO && !e.a ? { ...e, a, answeredAt: NOW } : e)) })));
        return hive.routeHumanAnswer('c', QO, a);
      };
      return { merged, answer };
    });
}

test('ask_lime on_approve with approve_answers keeps the options and marks the approving ones', (t) => {
  const a = hiveRoot(t, [card()]);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-approve-repo-'));
  t.after(() => rmTree(repo));
  const g = (...x) => require('node:child_process').execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...x]);
  g('init', '-b', 'main'); g('commit', '--allow-empty', '-m', 'x'); g('checkout', '-b', 'w1/c'); g('commit', '--allow-empty', '-m', 'y'); g('checkout', 'main');
  const r = askLime({ hiveRoot: a.root, agentId: 'god', cardId: 'c1', kind: 'decision', questionMd: QO, answers: OPTS, approveAnswers: ['Take A'], onApprove: { type: 'merge', repo, worktree: repo, branch: 'w1/c', target: 'main' }, outboxDir: a.out });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.patchPayload.body.humanQAAppend.approves, ['Take A']);
  assert.deepEqual(r.patchPayload.body.humanQAAppend.answers, OPTS);
});

test('an approving label on a card with an approveAction merges; the other label does not', async (t) => {
  const f = await actionCard(t, ['Take A']);
  f.answer('Take A');
  assert.equal(f.merged.length, 1);
  const g = await actionCard(t, ['Take A']);
  g.answer('Take B');
  assert.equal(g.merged.length, 0);
});

test('without approves a picked label does not merge an approveAction card', async (t) => {
  const f = await actionCard(t, undefined);
  f.answer('Take A');
  assert.equal(f.merged.length, 0);
});
