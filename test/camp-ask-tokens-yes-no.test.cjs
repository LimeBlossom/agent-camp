'use strict';

// Card task-20261205211906-1979: a yes/no (or labelled) decision on a PokeCamp card may carry the typed
// tokens field. When Lime answers Yes to that ask and the tokens net is higher, the harness records
// tokens.limeApproval, the same as an on_approve merge ask does. Without the tokens flag nothing is recorded.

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

test('the task patch keeps tokensAsk on the humanQA entry and refuses a non-boolean one', () => {
  const tasks = [card({ status: 'doing' })];
  const ok = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks, now: NOW, body: { id: 'c1', tokens: HIGHER, humanQAAppend: { q: Q, answers: 'yes_no', tokensAsk: true } } });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.patch.humanQA[0].tokensAsk, true);
  const bad = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks, now: NOW, body: { id: 'c1', humanQAAppend: { q: Q, tokensAsk: 'yes' } } });
  assert.equal(bad.ok, false);
});

// ── Lime's Yes records the approval, through the same answer route as on_approve ──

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

test('Lime answering Yes to a tokensAsk yes_no ask records tokens.limeApproval', async (t) => {
  const f = await setup(t, [{ q: Q, askedAt: NOW, answers: 'yes_no', tokensAsk: true }]);
  assert.equal(f.get().tokens.limeApproval, undefined, 'unapproved before Lime answers');
  f.answer('Yes');
  assert.match(f.get().tokens.limeApproval, /^Lime approved/);
});

test('a hedged or changed answer to a tokensAsk ask records nothing', async (t) => {
  const f = await setup(t, [{ q: Q, askedAt: NOW, answers: 'yes_no', tokensAsk: true }]);
  f.answer('yes, but make it 120 characters');
  assert.equal(f.get().tokens.limeApproval, undefined);
});

test('a Yes to an ask that did not carry tokens records nothing', async (t) => {
  const f = await setup(t, [{ q: Q, askedAt: NOW, answers: 'yes_no' }]);
  f.answer('Yes');
  assert.equal(f.get().tokens.limeApproval, undefined);
});
