'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-06T19:23:00Z';
const card = { id: 'c1', title: 'T', status: 'todo', assignee: 'charmander-mv1d931e', project: 'PokeCamp', dependsOn: [] };
const patch = (humanQAAppend, extra = {}) =>
  planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: [card], now: NOW, body: { id: 'c1', humanQAAppend, ...extra } });

test('a decision with no answers, on_approve or secret is refused and names ask_lime', () => {
  const r = patch({ q: 'Which way?' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /ask_lime/);
  assert.match(r.reason, /answers/);
});

test('task-create refuses it too', () => {
  const r = planTaskMessage({ act: 'task-create', sender: 'god', isBoss: true, tasks: [], now: NOW,
    body: { id: 'n1', title: 'T', assignee: 'charmander-mv1d931e', project: 'PokeCamp', humanQAAppend: { q: 'Which way?' } } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /ask_lime/);
});

test('answers, an approveAction or a secret still pass', () => {
  assert.equal(patch({ q: 'Which?', answers: ['A', 'B'] }).ok, true);
  assert.equal(patch({ q: 'Yes?', answers: 'yes_no' }).ok, true);
  assert.equal(patch({ q: 'Key?', secret: 'apikey:openai' }).ok !== undefined, true);
  const action = { type: 'merge', repo: '/r', worktree: '/w', branch: 'b', target: 'main', head: 'abcdef1' };
  assert.doesNotMatch(String(patch({ q: 'Merge?' }, { approveAction: action }).reason), /ask_lime/);
});
