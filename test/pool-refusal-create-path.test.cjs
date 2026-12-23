'use strict';

// Card task-20261212150814-lo4bcj: the create path passed no bossId or worker needs to normalizePoolEdit,
// so the pool refusal listed the Boss and ignored needs.
const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const create = (extra) => planTaskMessage({
  act: 'task-create',
  body: { title: 'Needs unity', project: 'PokeCamp', ...HARM, assignment: 'pool', needs: ['unity'], steps: [{ title: 'tests', kind: 'code' }, { title: 'clip', kind: 'video' }] },
  sender: 'god-1', isBoss: true, tasks: [], now: '2026-12-12T20:00:00Z',
  knownAgentIds: new Set(['god-1', 'alpha-w', 'zeta-w']), bossId: 'god-1', ...extra
});

test('create-path pool refusal omits the Boss and workers lacking the needs', () => {
  const needs = { 'alpha-w': ['unity'], 'zeta-w': ['network'] };
  const r = create({ workerNeeds: (id) => needs[id] ?? [] });
  assert.equal(r.ok, false);
  assert.ok(r.reason.includes('alpha-w'), r.reason);
  assert.ok(!r.reason.includes('zeta-w'), r.reason);
  assert.ok(!r.reason.includes('god-1'), r.reason);
});

test('create-path pool refusal says no worker is eligible when none has the needs', () => {
  const r = create({ workerNeeds: () => [] });
  assert.equal(r.ok, false);
  assert.match(r.reason, /No worker is eligible/);
});
