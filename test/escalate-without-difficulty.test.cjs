'use strict';

// camp-escalation-ignored-without-difficulty: a send-back escalation applies at any difficulty
// (shared/modelTiers.ts cardEscalation). A non-Boss card whose step has no difficulty walks medium
// by default, and its escalation must still put the escalation tier first.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { cardWalkFields, resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');

const NOW = Date.parse('2026-12-04T12:00:00Z');
const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-5' };
const HAIKU = { provider: 'claude', model: 'claude-haiku-5-5' };
const LISTS = { top: [FABLE], strong: [OPUS], medium: [SONNET], light: [HAIKU] };
const cand = (e) => ({ engine: e.model, label: `${e.provider}/${e.model}` });

// A card whose only step has no difficulty; the escalation was stored by a send-back rework.
const cardNoDifficulty = (escalation) => ({
  id: 'c',
  dependsOn: [],
  createdAt: '2026-12-04T00:00:00Z',
  status: 'blocked',
  assignee: 'w1',
  ...(escalation ? { escalation } : {})
});

test('a card with no difficulty and a send-back escalation walks the escalation tier first', () => {
  const card = cardNoDifficulty({ reason: 'wrong approach twice', source: 'send-back', tier: 'strong', from: 'claude-sonnet-5-5', step: 1 });
  const fields = cardWalkFields(card);
  assert.equal(fields.difficulty, undefined, 'the card carries no difficulty');
  assert.equal(fields.escalation?.tier, 'strong', 'the escalation survives cardWalkFields at any difficulty');
  const walk = resolveAgentWalk({ tiers: LISTS, agentTier: 'medium', difficulty: fields.difficulty, escalation: fields.escalation, nowMs: NOW });
  assert.equal(walk.walk[0].entry.model, OPUS.model, 'the escalation tier (strong, Opus) is first');
});

test('without an escalation a no-difficulty card keeps the normal medium walk', () => {
  const walk = resolveAgentWalk({ tiers: LISTS, agentTier: 'medium', difficulty: undefined, nowMs: NOW });
  assert.equal(walk.walk[0].entry.model, SONNET.model);
});

test('the escalation reaches the walk through the agentWalk guard, not only when a difficulty is set', () => {
  // agentWalk (src/main/index.ts) builds the walk. Its escalation gate must not be keyed on difficulty:
  // it applies to any non-Boss walk over a card (forCard), so the SDK wake picker (sdkWakeModelFor ->
  // agentPicker.walk -> agentWalk) gets it too.
  const source = fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8');
  const body = source.match(/function agentWalk\([\s\S]*?\n\}\n/);
  assert.ok(body, 'agentWalk is defined in main');
  assert.doesNotMatch(body[0], /difficulty\s*\?\s*forCardOf/, 'the escalation is not gated on a difficulty');
  assert.match(body[0], /const onCard = forCard && !a\.isGod;[\s\S]*?const escalation = onCard \? forCardOf\(a\.id\)\?\.escalation : undefined;/,
    'the escalation follows the same card-and-not-Boss gate as difficulty');
});

test('the Boss walk never takes a card escalation', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8');
  const body = source.match(/function agentWalk\([\s\S]*?\n\}\n/)[0];
  assert.match(body, /const onCard = forCard && !a\.isGod;/, 'the Boss (isGod) is excluded from the escalation');
});
