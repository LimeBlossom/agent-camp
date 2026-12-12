'use strict';

// escalation-one-round: an escalation lasts one round. The next send-back without escalate,
// and any difficulty change, clear it. A step-less escalation (stored before steps existed)
// has expired, so it never walks the card to top.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { cardEscalation, resolveAgentWalk, tierWalk } = loadTs('src/shared/modelTiers.ts');
const { pickAgentEntry } = loadTs('src/main/tierPick.ts');
const { buildModelPick } = loadTs('src/main/modelPick.ts');

const NOW = Date.parse('2026-12-06T12:00:00Z');
const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-5' };
const HAIKU = { provider: 'claude', model: 'claude-haiku-5-5' };
const LISTS = { top: [FABLE], strong: [OPUS], medium: [SONNET], light: [HAIKU] };
const BASE = { dependsOn: [], createdAt: '2026-12-01T00:00:00Z' };
const cand = (e) => ({ engine: e.model, label: `${e.provider}/${e.model}` });

// A step-less escalation, as stored by camp before steps existed (card snip-20261129-231059).
const LEGACY = { reason: 'old wrong approach', by: 'god', at: '2026-11-29T23:49:00.000Z', source: 'send-back' };

async function floor(t, card = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-escalation-one-round-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.setModelTiersSource(() => LISTS);
  hive.setCurrentEntrySource((id) => (id === 'w1' ? SONNET : undefined));
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', difficulty: 'normal', ...BASE, ...card }]);
  const cardNow = () => hive.tasks().tasks.find((x) => x.id === 'c');
  let n = 0;
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', agent, 'outbox', `m${n++}.json`), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  return { hive, cardNow, send };
}

const rework = (escalate) => ({ to: 'w1', act: 'request', subject: 'rework', body: 'again', rework: 'c', escalate });
const ESC = { reason: 'wrong approach twice' };
const cleared = (c) => c.escalation === undefined || c.escalation === null;

test('a step-less legacy escalation has expired: it applies to no walk', () => {
  const card = { id: 'c', steps: undefined, escalation: LEGACY };
  assert.equal(cardEscalation(card), undefined);
  assert.deepEqual(tierWalk('medium', 'normal', cardEscalation(card)), tierWalk('medium', 'normal'));
  assert.equal(resolveAgentWalk({ tiers: LISTS, agentTier: 'medium', difficulty: 'normal', escalation: cardEscalation(card), nowMs: NOW }).escalated, undefined);
});

test('a step-bearing escalation on the current step still applies', () => {
  const card = { id: 'c', escalation: { reason: 'x', by: 'god', at: '2026-12-06T00:00:00Z', source: 'send-back', step: 1, tier: 'strong' } };
  assert.equal(cardEscalation(card)?.tier, 'strong');
});

test('a send-back without escalate clears a stored escalation (one round)', async (t) => {
  const { cardNow, send } = await floor(t);
  send('god-1', rework(ESC));
  assert.equal(cardNow().escalation.tier, 'strong');
  send('god-1', rework(false));
  assert.ok(cleared(cardNow()), 'the next send-back without escalate clears it');
  assert.equal(cardEscalation(cardNow()), undefined);
});

test('a send-back without escalate clears a legacy step-less escalation too', async (t) => {
  const { cardNow, send } = await floor(t, { escalation: LEGACY });
  send('god-1', rework(false));
  assert.ok(cleared(cardNow()), 'a legacy escalation is migrated away by the next send-back');
});

test('a send-back with escalate replaces the escalation rather than keeping the old one', async (t) => {
  const { cardNow, send } = await floor(t, { escalation: LEGACY });
  send('god-1', rework(ESC));
  assert.equal(cardNow().escalation.reason, 'wrong approach twice');
  assert.equal(cardNow().escalation.step, 1);
});

test('a difficulty change clears the escalation', async (t) => {
  const { cardNow, send } = await floor(t);
  send('god-1', rework(ESC));
  assert.equal(cardNow().escalation.tier, 'strong');
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c', difficulty: 'easy' } });
  assert.equal(cardNow().difficulty, 'easy');
  assert.ok(cleared(cardNow()), 'a difficulty patch ends the escalation');
  assert.equal(cardEscalation(cardNow()), undefined);
});

test('a difficulty patch that names the same difficulty leaves the escalation alone', async (t) => {
  const { cardNow, send } = await floor(t);
  send('god-1', rework(ESC));
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c', difficulty: 'normal' } });
  assert.equal(cardNow().escalation.tier, 'strong');
});

test('an escalation that sets the front of the walk is logged as "escalation", not "send-back"', () => {
  const card = { id: 'c', sendBacks: 1, escalation: { reason: 'x', by: 'god', at: '2026-12-06T00:00:00Z', source: 'send-back', step: 1, tier: 'strong' } };
  const escalation = cardEscalation(card);
  const walk = resolveAgentWalk({ tiers: LISTS, agentTier: 'medium', difficulty: 'normal', escalation, nowMs: NOW });
  const pick = pickAgentEntry({ walk, candidateOf: cand, readings: {}, nowMs: NOW });
  const out = buildModelPick({ agentId: 'w1', card: 'c', walk, pick, candidateOf: cand, readings: {}, sendBacks: 1 });
  assert.equal(out.assignmentReason, 'escalation');
});

test('a plain send-back with no escalation is still logged as "send-back"', () => {
  const walk = resolveAgentWalk({ tiers: LISTS, agentTier: 'medium', difficulty: 'normal', nowMs: NOW });
  const pick = pickAgentEntry({ walk, candidateOf: cand, readings: {}, nowMs: NOW });
  const out = buildModelPick({ agentId: 'w1', card: 'c', walk, pick, candidateOf: cand, readings: {}, sendBacks: 1 });
  assert.equal(out.assignmentReason, 'send-back');
});
