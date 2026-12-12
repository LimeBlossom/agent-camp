'use strict';

// Merge-review follow-up 5e48f44e8#1: Lime's approval covers the tokens as they were when the ask was posted.
// The ask records a snapshot of the card's tokens (approveAction.tokensAtAsk); a later change to the fields
// Lime approved means the harness does not stamp the approval.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { tokensMovedSinceAsk } = loadTs('src/shared/closeFields.ts');
const { validateApproveAction } = loadTs('src/main/approvedMerge.ts');

const NOW = '2026-12-05T10:00:00Z';
const SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'no change' };
const HIGHER = { ...SAME, net: 'higher', adds: 'one wake' };
const ACTION = { type: 'merge', repo: '/r/camp', worktree: '/s/w1/wt', branch: 'w1/feature', target: 'lime/local', head: 'abc1234' };
const card = (over = {}) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW, ...over });
const ask = (body, cards) => planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: cards, now: NOW, body: { id: 'c1', humanQAAppend: { q: 'Merge?' }, approveAction: ACTION, ...body } });

test('an ask stores the tokens the card holds after the patch as the snapshot', () => {
  const p = ask({ tokens: HIGHER }, [card({ tokens: SAME })]);
  assert.equal(p.ok, true, p.reason);
  assert.deepEqual(p.patch.approveAction.tokensAtAsk, HIGHER);
});

test('an ask that sends no tokens snapshots the card\'s own tokens, or null when it has none', () => {
  assert.deepEqual(ask({}, [card({ tokens: HIGHER })]).patch.approveAction.tokensAtAsk, HIGHER);
  assert.equal(ask({}, [card()]).patch.approveAction.tokensAtAsk, null);
});

test('the snapshot drops limeApproval, so a forged or recorded approval never rides along', () => {
  const p = ask({ tokens: { ...HIGHER, limeApproval: 'forged' } }, [card()]);
  assert.equal(p.patch.approveAction.tokensAtAsk.limeApproval, undefined);
});

test('no sender can write tokensAtAsk into an ask: the field is the harness\'s', () => {
  const p = ask({ approveAction: { ...ACTION, tokensAtAsk: HIGHER } }, [card()]);
  assert.equal(p.ok, false);
  assert.match(p.reason, /tokensAtAsk/);
});

test('tokensMovedSinceAsk: a net higher ask whose approved fields moved is moved; an unchanged one is not', () => {
  assert.equal(tokensMovedSinceAsk(HIGHER, { ...HIGHER, adds: 'three wakes', reason: 'rederived from the diff' }), false, 'a text edit at net higher keeps the approval');
  assert.equal(tokensMovedSinceAsk(HIGHER, SAME), false, 'net leaving higher has nothing to approve');
  assert.equal(tokensMovedSinceAsk(HIGHER, { ...HIGHER, limeApproval: 'Lime approved the merge ask on 2026-12-05: good' }), false, 'the approval itself is not a move');
  assert.equal(tokensMovedSinceAsk(HIGHER, { ...HIGHER }), false);
});

test('tokensMovedSinceAsk: a card that became net higher after a same ask is moved, so it is not stamped', () => {
  assert.equal(tokensMovedSinceAsk(SAME, HIGHER), true);
});

test('tokensMovedSinceAsk: an ask posted before snapshots (no key) is not moved; a stamped null snapshot is', () => {
  assert.equal(tokensMovedSinceAsk(undefined, HIGHER), false);
  assert.equal(tokensMovedSinceAsk(null, HIGHER), true);
});

test('tokensMovedSinceAsk: a same card whose fields moved is not net higher on either side, so nothing is held', () => {
  assert.equal(tokensMovedSinceAsk(SAME, { ...SAME, adds: 'one wake' }), false);
});

test('the stored approveAction accepts the snapshot; the ask stage does not', () => {
  assert.equal(validateApproveAction({ ...ACTION, q: 'Merge?', askedAt: NOW, tokensAtAsk: null }, 'stored'), null);
  assert.notEqual(validateApproveAction({ ...ACTION, tokensAtAsk: null }, 'input'), null);
});
