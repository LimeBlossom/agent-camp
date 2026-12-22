'use strict';

// An escalated card's next fresh start runs on the escalated tier even when the agent
// has a model pin; an unreachable escalated tier mails the Boss once per card and step.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');

const NOW = Date.parse('2026-12-13T14:14:00Z');
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const TIERS = { top: [], strong: [OPUS], medium: [SONNET], light: [] };
const ESC = { reason: 'send-back', detail: 'wrong approach', tier: 'strong' };
const card = { id: 'c1', title: 'c1', kind: 'code', status: 'todo', assignee: 'tepig', difficulty: 'normal' };

function rig({ escalation, blocked = [] } = {}) {
  const log = [];
  const mails = [];
  const p = createAgentPicker({
    now: () => NOW,
    nextCard: () => card,
    walk: (_id, step) => ({ ...resolveAgentWalk({ tiers: TIERS, agentTier: 'medium', nowMs: NOW, reservations: [], kind: step?.kind, ...(escalation ? { escalation } : {}) }), difficulty: 'normal' }),
    pin: () => ({ entry: SONNET, source: 'phone' }),
    usable: () => true,
    readings: () => ({}),
    candidateOf: (_id, e) => ({ engine: 'claude', label: e.model, blocked: blocked.includes(e.model) }),
    ledger: () => {},
    log: (row) => log.push(row),
    reportPin: (id, body) => mails.push({ id, body })
  });
  return { log, mails, choose: () => p.choose({ agentId: 'tepig', isGod: false, current: SONNET }) };
}

test('a pinned Sonnet escalated to strong picks Opus, reason escalation', () => {
  const { log, choose } = rig({ escalation: ESC });
  const pick = choose();
  assert.equal(pick.entry.model, 'claude-opus-5-5');
  assert.match(pick.reason, /pin claude\/claude-sonnet-5-6.* ignored: card escalated to strong/);
  const row = log.find((r) => r.kind === 'model-pick');
  assert.equal(row.assignmentReason, 'escalation');
  assert.ok(!row.pinned);
});

test('a pinned Sonnet with no escalation still picks Sonnet', () => {
  const { choose } = rig();
  assert.equal(choose().entry.model, 'claude-sonnet-5-6');
});

test('an escalation to a blocked strong tier mails the Boss once per card and step', () => {
  const { mails, choose } = rig({ escalation: ESC, blocked: ['claude-opus-5-5'] });
  choose();
  choose();
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, /sonnet/);
  assert.match(mails[0].body, /strong/);
});
