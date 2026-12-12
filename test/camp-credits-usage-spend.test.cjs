'use strict';

// The spend the promo ledger seeds from log.jsonl. Resumed Agent SDK sessions report a cumulative
// total_cost_usd, so a row logged before the session meter existed carries the whole session so far
// (no cumulative_cost_usd field). Summing those rows counts earlier turns again.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { creditsSpendFromLog } = loadTs('src/main/sdkSessionCost.ts');
const { CreditsLedger } = loadTs('src/main/creditsLedger.ts');

const READ_AT = Date.parse('2026-12-01T00:00:00Z');
const total = (rows) => creditsSpendFromLog(rows).reduce((a, r) => a + r.costUsd, 0);
const usage = (over) => ({ kind: 'credits-usage', ts: READ_AT + 1000, route: 'agent-sdk-worker', ...over });

test('a pre-meter session row carries the session total, so each row is only its increase over the row before', () => {
  const rows = [
    usage({ session_id: 'S1', cost_usd: 0.1 }),
    usage({ session_id: 'S1', cost_usd: 0.3 }),
    usage({ session_id: 'S1', cost_usd: 0.6 })
  ];
  assert.equal(total(rows), 0.6);
});

test('a metered row already carries its own delta and its cumulative, and is taken as logged', () => {
  const rows = [
    usage({ session_id: 'S2', cost_usd: 0.2, cumulative_cost_usd: 0.2 }),
    usage({ session_id: 'S2', cost_usd: 0.1, cumulative_cost_usd: 0.3 })
  ];
  assert.equal(Math.round(total(rows) * 100) / 100, 0.3);
});

test('a session that starts as a pre-meter row and continues metered counts its total once', () => {
  const rows = [
    usage({ session_id: 'S3', cost_usd: 0.4 }),
    usage({ session_id: 'S3', cost_usd: 0.7 }),
    usage({ session_id: 'S3', cost_usd: 0.2, cumulative_cost_usd: 0.9 })
  ];
  // The metered row's cost_usd is its delta from the 0.7 the session meter had already seen.
  assert.equal(Math.round(total(rows) * 100) / 100, 0.9);
});

test('a run without a session id counts once at its logged cost (merge review, card runner, probes)', () => {
  const rows = [
    usage({ route: 'agent-sdk-merge-review', cost_usd: 0.05 }),
    usage({ route: 'agent-sdk-merge-review', cost_usd: 0.05 }),
    usage({ route: 'agent-sdk-card-runner', cost_usd: 2.06 })
  ];
  assert.equal(Math.round(total(rows) * 100) / 100, 2.16);
});

test('a total that goes backwards is a new counter, as the session meter treats it', () => {
  const rows = [usage({ session_id: 'S4', cost_usd: 0.5 }), usage({ session_id: 'S4', cost_usd: 0.2 })];
  assert.equal(Math.round(total(rows) * 100) / 100, 0.7);
});

test('rows of other kinds, non-numeric costs and sessions with no id are ignored or taken raw', () => {
  const rows = [
    { kind: 'merge-review', ts: READ_AT + 1, costUsd: 9 },
    usage({ cost_usd: 'x' }),
    usage({ session_id: '', cost_usd: 0.25 })
  ];
  assert.equal(total(rows), 0.25);
});

test('the promo ledger seeded from a pre-meter session counts its total once, not every cumulative row', () => {
  const raw = [];
  for (let i = 1; i <= 64; i++) raw.push(usage({ session_id: 'S5', cost_usd: i / 100, ts: READ_AT + i }));
  let stored = null;
  const l = new CreditsLedger({
    load: () => stored, save: (s) => { stored = s; },
    usageRows: () => creditsSpendFromLog(raw), now: () => READ_AT + 100000,
    notifyBoss: () => {}
  });
  // Summing the 64 raw rows would charge 20.80; the session's real spend is its last total, 0.64.
  assert.equal(Math.round(l.state().spentUsd * 100) / 100, 0.64);
  assert.equal(Math.round(l.remaining() * 100) / 100, 99.36);
});
