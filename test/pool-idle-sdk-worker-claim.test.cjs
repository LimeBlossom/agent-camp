'use strict';

// Card camp-pool-skips-idle-sdk-worker: an idle agent-sdk worker (headless, no PTY) with a todo pool card it can take
// is claimed by the next pool pass, and preferredAssignee wins when that worker is idle.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');

const NOW = '2026-12-05T17:00:00Z';
const PROJECT = 'PokeCamp';
const pool = (id, extra = {}) => ({
  id, title: id, status: 'todo', dependsOn: [], priority: 'high',
  createdAt: NOW, project: PROJECT, assignment: 'pool', kind: 'code', ...extra
});
// An idle agent-sdk worker as index.ts builds it: registry dormant, no PTY, no SDK run in flight, no mail.
const idleSdkWorker = (id, extra = {}) => ({
  id, role: 'Credits engineer', dormant: true, restorable: true, live: false, startInFlight: false,
  wakingMail: false, onHold: false, quotaHeld: false,
  kinds: ['code', 'research'], projects: [PROJECT], needs: [], ...extra
});
const state = (workers, extra = {}) => ({ workers, ...extra });

test('an idle SDK worker is claimed for a todo pool card it can take', () => {
  const card = pool('sdk-idle-card');
  const planned = planPoolClaim([card], state([idleSdkWorker('squirtle')]));
  assert.ok(planned, 'a pass with an idle SDK worker must claim the card');
  assert.equal(planned.cardId, card.id);
  assert.equal(planned.assignee, 'squirtle');
});

test('preferredAssignee wins when that SDK worker is idle', () => {
  const card = pool('sdk-preferred-card', { preferredAssignee: 'bea' });
  const workers = [idleSdkWorker('ada'), idleSdkWorker('bea')];
  const planned = planPoolClaim([card], state(workers));
  assert.equal(planned?.assignee, 'bea');
});
