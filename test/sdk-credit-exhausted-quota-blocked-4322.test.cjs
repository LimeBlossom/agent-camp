'use strict';

// Card 4322: a credit-exhausted agentSdk worker counts as quota-blocked, so its doing cards release to the pool.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { CreditsLedger, sdkCreditQuotaBlocked } = loadTs('src/main/creditsLedger.ts');

const NOW = '2026-12-11T10:48:00Z';
const ledger = () => {
  let saved = null;
  return new CreditsLedger({
    load: () => saved, save: (s) => { saved = s; }, usageRows: () => [],
    now: () => Date.parse('2026-12-11T10:48:00Z'), notifyBoss: () => {}
  });
};
const release = (ownerQuotaBlocked) => planTaskMessage({
  act: 'task-patch', body: { id: 'c1', assignment: 'pool' },
  tasks: [{ id: 'c1', title: 'c1', status: 'doing', dependsOn: [], priority: 'medium', createdAt: NOW, project: 'PokeCamp', kind: 'code', assignment: 'pool', assignee: 'sq', startedAt: NOW }],
  sender: 'god', isBoss: true, now: NOW, knownAgentIds: new Set(['god', 'sq']), bossId: 'god',
  headOnBranch: () => 'a'.repeat(40), poolOwnerSettled: () => 'sq has a session', ownerQuotaBlocked
});

test('an exhausted credit blocks an enrolled sdk worker only, and a fresh Billing reading clears it', () => {
  const l = ledger();
  assert.equal(sdkCreditQuotaBlocked(true, l), false);
  l.exhaust('Credit balance is too low');
  assert.equal(sdkCreditQuotaBlocked(true, l), true);
  assert.equal(sdkCreditQuotaBlocked(false, l), false);
  assert.equal(l.setAnchor(50).ok, true);
  assert.equal(sdkCreditQuotaBlocked(true, l), false);
});

test('the doing card of a credit-exhausted worker releases to the pool', () => {
  const l = ledger();
  l.exhaust('Credit balance is too low');
  const r = release((id) => sdkCreditQuotaBlocked(id === 'sq', l));
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.patch.status, 'todo');
  assert.equal(r.patch.assignee, '');
  const fresh = ledger();
  assert.equal(release((id) => sdkCreditQuotaBlocked(id === 'sq', fresh)).ok, false);
});
