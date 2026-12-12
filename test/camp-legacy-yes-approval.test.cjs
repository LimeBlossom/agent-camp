'use strict';

// Card task-20261205211906-1979: a Yes Lime already gave to a yes_no ask on a PokeCamp card (asked before the
// tokensAsk flag existed, so no limeApproval was recorded) approves a net higher close the same as a flagged ask.
// Card task-20261205093219-1872 and task-20261206100945-2073 are the cases this covers.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-06T20:00:00Z';
const SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'no new turns' };
const HIGHER = { ...SAME, net: 'higher', adds: 'a wake per ask' };
const yesAsk = (over = {}) => ({
  q: '**Keep the Unity-wait change? It adds 178 characters.**', askedAt: '2026-12-06T10:19:37Z', askedBy: 'god',
  answers: 'yes_no', a: 'Yes', answeredAt: '2026-12-06T19:33:48Z', ...over,
});
const card = (over = {}) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', dependsOn: [], createdAt: NOW, ...over });
const plan = (isBoss, body, cards) => planTaskMessage({ act: 'task-patch', sender: isBoss ? 'god' : 'w1', isBoss, tasks: cards, now: NOW, body: { id: 'c1', ...body } });

test('an existing answered Yes to a yes_no ask on the card approves a Boss close with net higher tokens', () => {
  const c = card({ humanQA: [yesAsk()], tokens: HIGHER });
  const p = plan(true, { status: 'done', tokens: HIGHER }, [c]);
  assert.equal(p.ok, true, p.reason);
  const written = p.patch?.tokens ?? p.patch?.body?.tokens;
  assert.match(written?.limeApproval ?? '', /Lime answered Yes/);
});

test('a Yes that is not on a yes_no ask, or was answered No, does not approve a higher close', () => {
  const noAns = card({ humanQA: [yesAsk({ a: 'No' })] });
  const labelled = card({ humanQA: [yesAsk({ answers: ['A', 'B'] })] });
  for (const c of [noAns, labelled]) {
    const p = plan(true, { status: 'done', tokens: HIGHER }, [c]);
    assert.equal(p.ok, false);
    assert.match(p.reason, /needs Lime's approval/);
  }
});

test('a worker cannot use an old Yes to approve its own higher net: the harness stamps only a Boss patch', () => {
  const c = card({ humanQA: [yesAsk()] });
  const p = plan(false, { tokens: HIGHER }, [c]);
  assert.equal(p.ok, true, p.reason);
  const written = p.patch?.tokens ?? p.patch?.body?.tokens;
  assert.equal(written?.limeApproval, undefined);
});

test('the latest answered yes_no decides: a later No overrides an earlier Yes', () => {
  const c = card({ humanQA: [yesAsk(), yesAsk({ q: '**Later?**', a: 'No', answeredAt: '2026-12-06T19:40:00Z' })] });
  const p = plan(true, { status: 'done', tokens: HIGHER }, [c]);
  assert.equal(p.ok, false);
});

// Card task-20261206-legacy-yes-scope: the bridge covers only asks made before ask_lime carried tokens (the 1979 merge).
const approvalOf = (c) => {
  const p = plan(true, { status: 'done', tokens: HIGHER }, [c]);
  return { p, written: p.patch?.tokens ?? p.patch?.body?.tokens };
};

test('a new untagged yes_no Yes (asked after the cut-off) does not approve a higher close', () => {
  const { p } = approvalOf(card({ humanQA: [yesAsk({ q: 'Start this now?', askedAt: '2026-12-07T09:00:00Z' })], tokens: HIGHER }));
  assert.equal(p.ok, false);
  assert.match(p.reason, /needs Lime's approval/);
});

test('a pre-cut-off untagged Yes still approves; a tokensAsk Yes after the cut-off approves too', () => {
  const old = approvalOf(card({ humanQA: [yesAsk({ askedAt: '2026-12-06T19:00:00Z' })], tokens: HIGHER }));
  assert.equal(old.p.ok, true, old.p.reason);
  assert.match(old.written?.limeApproval ?? '', /Lime answered Yes/);
  const tagged = approvalOf(card({ humanQA: [yesAsk({ askedAt: '2026-12-07T09:00:00Z', tokensAsk: true })], tokens: HIGHER }));
  assert.equal(tagged.p.ok, true, tagged.p.reason);
  assert.match(tagged.written?.limeApproval ?? '', /Lime answered Yes/);
});
