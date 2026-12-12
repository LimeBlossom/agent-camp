'use strict';

// Live 2026-12-05: a pool-claimed worker was re-picked every minute (chosen claude/claude-sonnet-5-5,
// previous the saved entry) and the session never switched or started. A pick that differs from the
// running engine and repeats unchanged is an error logged once and mailed to the Boss, not a silent loop.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createAgentPicker, SWITCH_LOOP_PICKS } = loadTs('src/main/agentPick.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');

const NOW = Date.parse('2026-12-05T11:35:00Z');
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-5' };
const HAIKU = { provider: 'claude', model: 'claude-haiku-5-5' };
const TIERS = { top: [], strong: [], medium: [SONNET], light: [HAIKU] };
const card = { id: 'c1', title: 'c1', kind: 'code', status: 'todo', assignee: 'bulbasaur', difficulty: 'normal' };

function rig() { return rigWith({}); }
function rigWith(over) {
  const s = { ledger: [], reports: [], card: { ...card } };
  const p = createAgentPicker({
    now: () => NOW,
    nextCard: () => s.card,
    walk: () => resolveAgentWalk({ tiers: TIERS, agentTier: 'medium', nowMs: NOW, reservations: [], kind: 'code' }),
    pin: () => null,
    usable: () => true,
    readings: () => ({}),
    candidateOf: (_id, e) => ({ engine: 'claude', label: `${e.provider}/${e.model}` }),
    ledger: (row) => s.ledger.push(row),
    reportPin: () => {},
    reportSwitchLoop: (id, text) => s.reports.push({ id, text }),
    ...over
  });
  return { s, p };
}
const errors = (s) => s.ledger.filter((r) => r.kind === 'agent-pick-error');

test('a differing pick repeated with no switch is reported once', () => {
  const { s, p } = rig();
  for (let i = 0; i < SWITCH_LOOP_PICKS + 3; i++) p.choose({ agentId: 'bulbasaur', isGod: false, current: HAIKU });
  assert.equal(s.reports.length, 1);
  assert.equal(errors(s).length, 1);
  assert.match(errors(s)[0].error, /claude-haiku-5-5/);
  assert.match(errors(s)[0].error, /claude-sonnet-5-5/);
});

test('picks below the threshold report nothing', () => {
  const { s, p } = rig();
  for (let i = 0; i < SWITCH_LOOP_PICKS - 1; i++) p.choose({ agentId: 'bulbasaur', isGod: false, current: HAIKU });
  assert.equal(s.reports.length, 0);
});

test('a switch (the next pick sees the chosen engine) clears the count and a later loop reports again', () => {
  const { s, p } = rig();
  for (let i = 0; i < SWITCH_LOOP_PICKS; i++) p.choose({ agentId: 'bulbasaur', isGod: false, current: HAIKU });
  p.choose({ agentId: 'bulbasaur', isGod: false, current: SONNET });
  for (let i = 0; i < SWITCH_LOOP_PICKS; i++) p.choose({ agentId: 'bulbasaur', isGod: false, current: HAIKU });
  assert.equal(s.reports.length, 2);
});

test('a pick equal to the running engine never counts', () => {
  const { s, p } = rig();
  for (let i = 0; i < SWITCH_LOOP_PICKS + 2; i++) p.choose({ agentId: 'bulbasaur', isGod: false, current: SONNET });
  assert.equal(s.reports.length, 0);
});

test('a god pick that differs from its session, repeated, sends no switch-loop mail', () => {
  const { s, p } = rig();
  for (let i = 0; i < SWITCH_LOOP_PICKS + 2; i++) p.choose({ agentId: 'bulbasaur', isGod: true, current: HAIKU });
  assert.equal(s.reports.length, 0);
  assert.equal(errors(s).length, 0);
});

test('a quota-blocked pick repeated three times sends no switch-loop mail', () => {
  const { s, p } = rigWith({ usable: () => false });
  for (let i = 0; i < SWITCH_LOOP_PICKS + 2; i++) {
    const r = p.choose({ agentId: 'bulbasaur', isGod: false, current: HAIKU });
    assert.equal(r.quotaBlocked, true);
  }
  assert.equal(s.reports.length, 0);
  assert.equal(errors(s).length, 0);
});

test('a silent pick (report: false, e.g. headless SDK wake) that differs from roster current, repeated, sends no switch-loop mail', () => {
  const { s, p } = rig();
  for (let i = 0; i < SWITCH_LOOP_PICKS + 2; i++) {
    p.choose({ agentId: 'bulbasaur', isGod: false, current: HAIKU, report: false });
  }
  assert.equal(s.reports.length, 0);
  assert.equal(errors(s).length, 0);
});
