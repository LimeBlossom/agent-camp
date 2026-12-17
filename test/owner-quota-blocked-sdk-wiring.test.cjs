'use strict';

// Card locqqs: the mainPool.ts hive.setOwnerQuotaBlocked closure (card 4322) reports a credit-exhausted agentSdk worker
// as quota-blocked. mainPool.ts cannot be loaded in a test, so the closure (mainPool.ts) and isAgentSdkAgent (mainBrokers.ts) are cut from source
// and run against stubbed roster and hold state with the real CreditsLedger and sdkCreditQuotaBlocked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');

const { CreditsLedger, sdkCreditQuotaBlocked } = loadTs('src/main/creditsLedger.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const POOL = fs.readFileSync(path.join(__dirname, '..', 'src/main/mainPool.ts'), 'utf8');
const BROKERS = fs.readFileSync(path.join(__dirname, '..', 'src/main/mainBrokers.ts'), 'utf8');
const NOW_ISO = '2026-12-11T10:48:00Z';
const SDK = 'sq';
const PTY = 'pk';

/** The balanced (...) group that starts at the first "(" at or after from. */
function parenGroup(src, from) {
  const open = src.indexOf('(', from);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return src.slice(open + 1, i);
  }
  throw new Error('unbalanced parens after ' + from);
}

function cut(src, name, marker) {
  const at = src.indexOf(marker);
  assert.notEqual(at, -1, name + ' no longer has ' + marker);
  assert.equal(src.indexOf(marker, at + 1), -1, name + ' has more than one ' + marker);
  return at;
}

function toJs(src) {
  return ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

const CLOSURE_SRC = parenGroup(POOL, cut(POOL, 'mainPool.ts', 'hive.setOwnerQuotaBlocked('));
const IS_SDK_SRC = (() => {
  const at = cut(BROKERS, 'mainBrokers.ts', 'function isAgentSdkAgent(');
  const end = BROKERS.indexOf('\n}\n', at);
  return BROKERS.slice(at, end + 2);
})();

/** The closure as mainPool.ts wires it, over stubbed module state. */
function wire({ enrolled = [SDK], roster = [], pending = [], checkpoints = [], ledger, quotaBlocked = () => false, seen = [] }) {
  const isAgentSdkAgent = new Function('readConfig', toJs(IS_SDK_SRC) + '\nreturn isAgentSdkAgent;')(() => ({ agentSdkAgents: enrolled }));
  const deps = {
    limitRosterAgents: () => ({ live: roster, dormant: [] }),
    pendingSwitches: new Map(pending.map((id) => [id, {}])),
    checkpointRestarts: new Set(checkpoints),
    quotaBlockedFor: (id, entry, now, ex) => { seen.push(id); return quotaBlocked(id, entry, now, ex); },
    exhaustedEngines: () => ({}),
    sdkCreditQuotaBlocked,
    isAgentSdkAgent,
    creditsLedger: ledger
  };
  const names = Object.keys(deps);
  return new Function(...names, 'return (' + toJs(CLOSURE_SRC).trim().replace(/;$/, '') + ');')(...names.map((n) => deps[n]));
}

function ledger() {
  let saved = null;
  return new CreditsLedger({
    load: () => saved, save: (s) => { saved = s; }, usageRows: () => [],
    now: () => Date.parse(NOW_ISO), notifyBoss: () => {}
  });
}

function exhausted() {
  const l = ledger();
  l.exhaust('Credit balance is too low');
  return l;
}

const row = (id) => ({ id, current: { provider: 'claude', model: 'claude-sonnet-5-5' } });

test('an enrolled sdk worker with an exhausted credit is quota-blocked, even off the roster', () => {
  assert.equal(wire({ ledger: exhausted() })(SDK), true);
  assert.equal(wire({ ledger: exhausted(), roster: [row(SDK)] })(SDK), true);
});

test('a pending switch or checkpoint restart does not mask an exhausted credit', () => {
  assert.equal(wire({ ledger: exhausted(), roster: [row(SDK)], pending: [SDK], checkpoints: [SDK] })(SDK), true);
});

test('an exhausted credit does not block an agent outside agentSdkAgents', () => {
  const seen = [];
  assert.equal(wire({ ledger: exhausted(), roster: [row(PTY)], seen })(PTY), false);
  assert.deepEqual(seen, [PTY], 'a PTY agent still goes through quotaBlockedFor');
});

test('with credit left, the sdk worker falls through to the engine hold check', () => {
  const seen = [];
  assert.equal(wire({ ledger: ledger(), roster: [row(SDK)], seen })(SDK), false);
  assert.deepEqual(seen, [SDK]);
  assert.equal(wire({ ledger: ledger(), roster: [row(SDK)], quotaBlocked: () => true })(SDK), true);
  assert.equal(wire({ ledger: ledger(), roster: [row(SDK)], pending: [SDK], quotaBlocked: () => true })(SDK), false);
});

test('a fresh Billing reading lifts the block', () => {
  const l = exhausted();
  const blocked = wire({ ledger: l });
  assert.equal(blocked(SDK), true);
  assert.equal(l.setAnchor(50).ok, true);
  assert.equal(blocked(SDK), false);
});

test('the wired closure releases the exhausted worker\'s doing card to the pool', () => {
  const release = (ownerQuotaBlocked) => planTaskMessage({
    act: 'task-patch', body: { id: 'c1', assignment: 'pool' },
    tasks: [{ id: 'c1', title: 'c1', status: 'doing', dependsOn: [], priority: 'medium', createdAt: NOW_ISO, project: 'PokeCamp', kind: 'code', assignment: 'pool', assignee: SDK, startedAt: NOW_ISO }],
    sender: 'god', isBoss: true, now: NOW_ISO, knownAgentIds: new Set(['god', SDK]), bossId: 'god',
    headOnBranch: () => 'a'.repeat(40), poolOwnerSettled: () => SDK + ' has a session', ownerQuotaBlocked
  });
  const r = release(wire({ ledger: exhausted() }));
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.patch.status, 'todo');
  assert.equal(r.patch.assignee, '');
  assert.equal(release(wire({ ledger: ledger() })).ok, false);
});
