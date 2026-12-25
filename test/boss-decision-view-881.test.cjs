'use strict';

/**
 * Card 881 items 1 and 2: the Boss reads less. After a compaction the Decider is pointed at
 * boss-tasks.md (doing cards and cards waiting on the Boss) instead of my-tasks.md, which lists
 * every open card on the floor. renderBossDecisionView is pure, so these tests stay on data.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { renderBossDecisionView, renderTaskView } = loadTs('src/main/taskViews.ts');
const { bossCompactResumeText } = loadTs('src/shared/hiveNudge.ts');

const card = (id, status = 'todo', extra = {}) => ({ id, title: `Title ${id}`, assignee: 'bulba', status, dependsOn: [], ...extra });
const listed = (body) => [...body.matchAll(/^- `([^`]+)`/gm)].map((m) => m[1]);

const ledger = [
  card('routine-todo', 'todo', { priority: 'high', description: 'x'.repeat(300) }),
  card('pool-todo', 'todo', { assignee: undefined, assignment: 'pool' }),
  card('waits-on-dep', 'todo', { dependsOn: ['routine-todo'] }),
  card('live', 'doing'),
  card('held', 'todo', { bossTriage: { at: '2026-12-14T00:00:00Z', reason: 'needs a ruling' } }),
  card('stuck-no-wait', 'blocked'),
  card('dirty-dead', 'todo', { dirtyWorktreeWait: { holder: 'gone-1', path: '/wt/x', since: '2026-12-14T00:00:00Z', deadHolder: true } }),
  card('dirty-live', 'todo', { dirtyWorktreeWait: { holder: 'squirt', path: '/wt/y', since: '2026-12-14T00:00:00Z' } }),
  card('finished', 'done')
];

test('the Boss decision view lists doing cards and cards waiting on the Boss, nothing routine', () => {
  const body = renderBossDecisionView({ tasks: ledger, tasksPath: '/hive/tasks.json' });
  assert.deepEqual(listed(body).sort(), ['dirty-dead', 'held', 'live', 'stuck-no-wait']);
  assert.match(body, /`held`[^\n]*needs a ruling/, 'a hold names its reason');
  assert.match(body, /`dirty-dead`[^\n]*keep or discard/);
  assert.match(body, /`stuck-no-wait`[^\n]*blocked, no wait/);
});

test('the Boss decision view is smaller than the whole-floor my-tasks for the same ledger', () => {
  const floor = renderTaskView({ tasks: ledger, agentId: 'god', isBoss: true, tasksPath: '/hive/tasks.json' });
  const view = renderBossDecisionView({ tasks: ledger, tasksPath: '/hive/tasks.json' });
  assert.ok(view.length < floor.length, `${view.length} >= ${floor.length}`);
  assert.match(floor, /routine-todo/);
  assert.doesNotMatch(view, /routine-todo|pool-todo|waits-on-dep|dirty-live/);
});

test('an empty decision view says so', () => {
  assert.match(renderBossDecisionView({ tasks: [card('a')], tasksPath: '/t' }), /_Nothing waits on you\._/);
});

test('the compact-resume prompt points the Decider at boss-tasks.md, not the whole-floor my-tasks.md', () => {
  const text = bossCompactResumeText('/hive/agents/god', '');
  assert.match(text, /\/hive\/agents\/god\/boss-tasks\.md/);
  assert.doesNotMatch(text, /my-tasks\.md/);
});
