'use strict';

/**
 * A harness inform or done (AUTO-MERGED, worktree kept) needs no action, so it must not
 * wake a dormant agent into an idle session; it waits in the inbox for the next real wake.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { dormantWakeReason, mailWakesAgent } = loadTs('src/shared/dormantWake.ts');

const autoMerged = { id: 'm1', to: 'pam', from: 'harness', act: 'inform', subject: 'AUTO-MERGED b into lime/local: worktree kept' };

test('a harness inform alone does not wake a dormant agent', () => {
  assert.equal(dormantWakeReason('pam', [], [autoMerged]), null);
});

test('a harness done alone does not wake a dormant agent', () => {
  assert.equal(dormantWakeReason('pam', [], [{ ...autoMerged, act: 'done' }]), null);
});

test('harness mail flagged wake, or asking for action, still wakes', () => {
  assert.deepEqual(dormantWakeReason('pam', [], [{ ...autoMerged, wake: true }]), { taskIds: [], messageIds: ['m1'] });
  assert.deepEqual(dormantWakeReason('pam', [], [{ ...autoMerged, act: 'request' }]), { taskIds: [], messageIds: ['m1'] });
});

test('an inform from another agent still wakes', () => {
  assert.deepEqual(dormantWakeReason('pam', [], [{ ...autoMerged, from: 'jim' }]), { taskIds: [], messageIds: ['m1'] });
});

test('a harness inform does not hide real work beside it', () => {
  const why = dormantWakeReason('pam', [{ id: 't1', assignee: 'pam', status: 'todo' }], [autoMerged, { id: 'm2', to: 'pam', from: 'boss', act: 'request' }]);
  assert.deepEqual(why, { taskIds: ['t1'], messageIds: ['m2'] });
});

test('mailWakesAgent is the one predicate', () => {
  assert.equal(mailWakesAgent(autoMerged), false);
  assert.equal(mailWakesAgent({ ...autoMerged, from: 'boss' }), true);
});

test('the fresh-start hook defaults to re-picking and forwards explicit rework choices', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/main/index.ts'), 'utf8');
  const hook = src.slice(src.indexOf('hive.setFreshStartHook('));
  const call = hook.slice(0, hook.indexOf('});')).match(/freshRestart\(agentId, 'checkpoint'[^)]*\)/);
  assert.ok(call, 'hook calls freshRestart');
  assert.match(hook, /^hive\.setFreshStartHook\(\(agentId, _cardId, repick = true\)/);
  assert.match(call[0], /\{ repick \}/);
});
