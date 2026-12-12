'use strict';

// A Boss note that says "awaiting Boss merge" is prose, not a review request; only the harness's done park sets review (card 2397).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const card = (status, extra = {}) => ({ id: 'a', title: 'T', status, assignee: 'bulbasaur', dependsOn: [], ...extra });
const plan = (tasks, body, sender = 'god', isBoss = true) => planTaskMessage({ act: 'task-patch', body, sender, isBoss, tasks, now: 'x' });

test('a Boss notesAppend containing the phrase sets no review on an unstarted card', () => {
  const r = plan([card('todo')], { id: 'a', notesAppend: '2326 done, awaiting Boss merge.' });
  assert.equal(r.ok, true);
  assert.equal(r.patch.review, undefined);
});

test('a Boss notes rewrite containing the phrase sets no review on an unstarted card', () => {
  const r = plan([card('todo')], { id: 'a', notes: 'dep 2326 done, awaiting boss merge' });
  assert.equal(r.ok, true);
  assert.equal(r.patch.review, undefined);
});
