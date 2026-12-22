'use strict';
// Card 782: a pick that never spawned because the card clone was refused is reported as that refusal, not as a model-switch loop.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { createAgentPicker, SWITCH_LOOP_PICKS } = loadTs('src/main/agentPick.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const NOW = Date.parse('2026-12-05T11:35:00Z');
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const HAIKU = { provider: 'claude', model: 'claude-haiku-5-5' };
const TIERS = { top: [], strong: [], medium: [SONNET], light: [HAIKU] };
const card = { id: 'c1', title: 'c1', kind: 'code', status: 'todo', assignee: 'bulbasaur', difficulty: 'normal' };
function rig(cloneRefusal) {
  const s = { ledger: [], reports: [] };
  const p = createAgentPicker({
    now: () => NOW, nextCard: () => ({ ...card }),
    walk: () => resolveAgentWalk({ tiers: TIERS, agentTier: 'medium', nowMs: NOW, reservations: [], kind: 'code' }),
    pin: () => null, usable: () => true, readings: () => ({}),
    candidateOf: (_id, e) => ({ engine: 'claude', label: e.provider + '/' + e.model }),
    ledger: (row) => s.ledger.push(row), reportPin: () => {},
    reportSwitchLoop: (id, text) => s.reports.push({ id, text }),
    ...(cloneRefusal ? { cloneRefusal } : {})
  });
  return { s, p };
}
const loop = (p) => { for (let i = 0; i < SWITCH_LOOP_PICKS; i++) p.choose({ agentId: 'bulbasaur', isGod: false, current: HAIKU }); };

test('a recorded clone refusal replaces the switch-loop text', () => {
  const err = "branch b/c1 is checked out at /w/other (uncommitted edits, holder grookey)";
  const { s, p } = rig((id, c) => (c === 'c1' ? { error: err, kind: 'dirty' } : null));
  loop(p);
  assert.equal(s.reports.length, 1);
  assert.match(s.reports[0].text, /clone was refused \(dirty\)/);
  assert.ok(s.reports[0].text.includes(err));
  assert.doesNotMatch(s.reports[0].text, /restart the agent or check/);
  assert.equal(s.ledger.filter((r) => r.kind === 'agent-pick-error' && r.cloneRefused).length, 1);
});

test('a refusal for another card does not hide the switch loop', () => {
  const { s, p } = rig((id, c) => (c === 'other' ? { error: 'x', kind: 'live' } : null));
  loop(p);
  assert.match(s.reports[0].text, /switch is not happening/);
});
