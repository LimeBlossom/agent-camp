'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { FleetInputs } = loadTs('src/main/fleetInputs.ts');

function rig() {
  const calls = { registry: 0, tasks: 0, inbox: 0 };
  const stats = { '/h/registry.json': { mtimeMs: 1, size: 10 }, '/h/tasks.json': { mtimeMs: 1, size: 10 }, '/h/agents/a/inbox': { mtimeMs: 1, size: 0 } };
  const inputs = new FleetInputs({
    root: () => '/h',
    readRegistry: () => { calls.registry++; return { agents: {} }; },
    readTasks: () => { calls.tasks++; return { tasks: [] }; },
    countInbox: () => { calls.inbox++; return 2; },
    inboxDir: (id) => '/h/agents/' + id + '/inbox',
    stat: (p) => stats[p] ?? null
  });
  return { inputs, calls, stats };
}

test('card 2040: fleet:agents repeats no registry/tasks/inbox scan when no file changed', () => {
  const { inputs, calls } = rig();
  for (let i = 0; i < 3; i++) { inputs.registry(); inputs.tasks(); assert.equal(inputs.inboxBacklog('a'), 2); }
  assert.deepEqual(calls, { registry: 1, tasks: 1, inbox: 1 });
});

test('card 2040: the fleet snapshot reads registry, tasks and inbox through FleetInputs', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/main/index.ts'), 'utf8');
  const body = src.slice(src.indexOf('function writeFleetSnapshot(): void'), src.indexOf('function armHeartbeat'));
  assert.match(body, /fleetInputs\.registry/);
  assert.match(body, /fleetInputs\.tasks\(\)/);
  assert.match(body, /fleetInputs\.inboxBacklog/);
  assert.doesNotMatch(body, /hive\.(registry|tasks|inboxBacklog)\(/);
});

test('card 2040: a changed mtime reloads only that input', () => {
  const { inputs, calls, stats } = rig();
  inputs.registry(); inputs.tasks(); inputs.inboxBacklog('a');
  stats['/h/tasks.json'] = { mtimeMs: 2, size: 10 };
  stats['/h/agents/a/inbox'] = { mtimeMs: 2, size: 0 };
  inputs.registry(); inputs.tasks(); inputs.inboxBacklog('a');
  assert.deepEqual(calls, { registry: 1, tasks: 2, inbox: 2 });
});
