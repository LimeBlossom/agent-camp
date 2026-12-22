'use strict';

/**
 * A merged card that owes merge-review verdicts can only be closed by the Boss, so the Decider's
 * boss-tasks.md must list it under "Waiting on you"; my-tasks.md alone is Pichu's floor.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { renderBossDecisionView } = loadTs('src/main/taskViews.ts');

const finding = (id) => ({ id, text: `finding ${id}` });
const card = (id, status = 'todo', extra = {}) => ({ id, title: `Title ${id}`, assignee: '', assignment: 'pool', status, dependsOn: [], ...extra });
const listed = (body) => [...body.matchAll(/^- `([^`]+)`/gm)].map((m) => m[1]);

const ledger = [
  card('owes', 'todo', { mergeReview: { findings: [finding('abc123#1'), finding('abc123#2')] } }),
  card('judged', 'todo', { mergeReview: { findings: [finding('def456#1')] } }),
  card('worked', 'doing', { assignee: 'bulba', mergeReview: { findings: [finding('fed654#1')] } }),
  card('plain', 'todo')
];

test('a card owing merge-review verdicts waits on the Boss and names the owed ids', () => {
  const body = renderBossDecisionView({ tasks: ledger, tasksPath: '/hive/tasks.json', judged: new Set(['def456#1']) });
  assert.ok(listed(body).includes('owes'), body);
  assert.match(body, /`owes`[^\n]*review verdicts owed: abc123#1, abc123#2/);
});

test('fully judged cards and routine cards stay out of the waiting list', () => {
  const body = renderBossDecisionView({ tasks: ledger, tasksPath: '/hive/tasks.json', judged: new Set(['def456#1']) });
  assert.ok(!listed(body).includes('judged'));
  assert.ok(!listed(body).includes('plain'));
});

test('a doing card with owed verdicts stays under In progress, not Waiting on you', () => {
  const body = renderBossDecisionView({ tasks: ledger, tasksPath: '/hive/tasks.json', judged: new Set() });
  assert.match(body, /`worked` doing/);
  assert.doesNotMatch(body, /`worked`[^\n]*verdicts owed/);
});
