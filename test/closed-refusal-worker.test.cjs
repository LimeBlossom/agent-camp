'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

test('a worker patching the status of a done card is refused without naming the Boss as closer', () => {
  const card = { id: 'a', title: 'T a', status: 'done', assignee: 'grookey', dependsOn: [] };
  const plan = planTaskMessage({ act: 'task-patch', body: { id: 'a', status: 'doing' }, sender: 'grookey', isBoss: false, tasks: [card], now: '2026-12-13T12:00:00Z' });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /already done/);
  assert.match(plan.reason, /message to boss and Camp reopens it/);
  assert.doesNotMatch(plan.reason, /boss (closes|reviews|sets)/i);
});
