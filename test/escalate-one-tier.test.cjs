'use strict';

// camp-escalate-one-tier (Lime 2026-11-30): "The original failure was on sonnet, right? So
// failing it should raise it one level, not two." An escalation records the model the failed
// round ran on and the tier one above it (capped at top); the next session walks that tier
// first, and the card notes name the model it moves to.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { cardEscalation, resolveAgentWalk, escalationTarget } = loadTs('src/shared/modelTiers.ts');
const { pickAgentEntry, escalationLedger } = loadTs('src/main/tierPick.ts');

const NOW = Date.parse('2026-11-30T12:00:00Z');
const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-5' };
const HAIKU = { provider: 'claude', model: 'claude-haiku-5-5' };
const LISTS = { top: [FABLE], strong: [OPUS], medium: [SONNET], light: [HAIKU] };
const BASE = { dependsOn: [], createdAt: '2026-11-30T00:00:00Z' };
const cand = (e) => ({ engine: e.model, label: `${e.provider}/${e.model}` });

async function floor(t, difficulty = 'hard') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-escalate-one-tier-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.setModelTiersSource(() => LISTS);
  let current = SONNET;
  hive.setCurrentEntrySource((id) => (id === 'w1' ? current : undefined));
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', difficulty, ...BASE }]);
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c');
  let n = 0;
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', agent, 'outbox', `m${n++}.json`), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  return { hive, card, send, runOn: (e) => { current = e; } };
}

const rework = (escalate) => ({ to: 'w1', act: 'request', subject: 'rework', body: 'again', rework: 'c', escalate });
const ESC = { reason: 'wrong approach twice' };
const walkFor = (c) => resolveAgentWalk({ tiers: LISTS, agentTier: 'medium', difficulty: c.difficulty, escalation: cardEscalation(c), nowMs: NOW });
const firstPick = (c) => {
  const walk = walkFor(c);
  return { walk, pick: pickAgentEntry({ walk, candidateOf: cand, readings: {}, nowMs: NOW }) };
};

test('escalationTarget: one tier above the failed model, capped at top', () => {
  assert.deepEqual(escalationTarget(LISTS, SONNET), { tier: 'strong', from: 'claude-sonnet-5-5', to: 'claude-opus-5-5' });
  assert.deepEqual(escalationTarget(LISTS, OPUS), { tier: 'top', from: 'claude-opus-5-5', to: 'claude-fable-5-2' });
  assert.deepEqual(escalationTarget(LISTS, FABLE), { tier: 'top', from: 'claude-fable-5-2', to: 'claude-fable-5-2' });
  assert.deepEqual(escalationTarget(LISTS, HAIKU), { tier: 'medium', from: 'claude-haiku-5-5', to: 'claude-sonnet-5-5' });
  assert.equal(escalationTarget(LISTS, undefined).tier, 'top', 'an unknown failed model keeps the old top-tier escalation');
});

test('Sonnet round + escalate: the card moves to Opus, not Fable, and the notes say so', async (t) => {
  const { card, send } = await floor(t);
  send('god-1', rework(ESC));
  const c = card();
  assert.equal(c.escalation.tier, 'strong');
  assert.equal(c.escalation.from, 'claude-sonnet-5-5');
  assert.match(c.notes, /escalated by god-1 on send-back from claude-sonnet-5-5 to claude-opus-5-5 \(Strong\): wrong approach twice/);
  const { walk, pick } = firstPick(c);
  assert.equal(walk.tiers.includes('top'), false, 'no top tier after a Sonnet failure');
  assert.equal(pick.entry.model, 'claude-opus-5-5');
  assert.match(pick.reason, /escalated to strong/);
  assert.deepEqual(escalationLedger(walk, pick), { escalation: 'send-back', escalationDetail: 'wrong approach twice' });
});

test('Opus round + escalate: the card moves to Fable', async (t) => {
  const { card, send, runOn } = await floor(t);
  runOn(OPUS);
  send('god-1', rework(ESC));
  assert.equal(card().escalation.tier, 'top');
  assert.match(card().notes, /from claude-opus-5-5 to claude-fable-5-2 \(Top\)/);
  assert.equal(firstPick(card()).pick.entry.model, 'claude-fable-5-2');
});

test('Fable round + escalate: the card stays on Fable', async (t) => {
  const { card, send, runOn } = await floor(t);
  runOn(FABLE);
  send('god-1', rework(ESC));
  assert.equal(card().escalation.tier, 'top');
  assert.equal(firstPick(card()).pick.entry.model, 'claude-fable-5-2');
});

test('escalate:false keeps the current walk: no escalation, the same pick as before the rework', async (t) => {
  const { card, send } = await floor(t);
  const before = firstPick(card()).pick.entry.model;
  send('god-1', rework(false));
  assert.equal(card().escalation, undefined);
  assert.equal(cardEscalation(card()), undefined);
  assert.equal(firstPick(card()).pick.entry.model, before);
  assert.doesNotMatch(card().notes, /escalated/);
});

test('a second escalation steps up again from the model the second round ran on', async (t) => {
  const { card, send, runOn } = await floor(t);
  send('god-1', rework(ESC));
  assert.equal(card().escalation.tier, 'strong');
  runOn(OPUS);
  send('god-1', rework({ reason: 'still wrong on Opus' }));
  assert.equal(card().escalation.tier, 'top');
  assert.equal(card().escalation.from, 'claude-opus-5-5');
  assert.equal(firstPick(card()).pick.entry.model, 'claude-fable-5-2');
});

for (const difficulty of ['easy', 'normal']) {
  test(`${difficulty} card: escalated reworks step up, and a small fix ends the escalation`, async (t) => {
    const { card, send, runOn } = await floor(t, difficulty);
    send('god-1', rework(ESC));
    assert.equal(firstPick(card()).pick.entry.model, OPUS.model);
    assert.match(card().notes, /from claude-sonnet-5-5 to claude-opus-5-5/);

    runOn(OPUS);
    send('god-1', rework(false));
    assert.equal(cardEscalation(card()), undefined, 'a send-back without escalate ends the one-round escalation');
    assert.equal(firstPick(card()).pick.entry.model, difficulty === 'easy' ? HAIKU.model : SONNET.model);
    assert.equal(card().escalationHistory.length, 1);

    send('god-1', rework(ESC));
    assert.equal(firstPick(card()).pick.entry.model, FABLE.model);
    assert.match(card().notes, /from claude-opus-5-5 to claude-fable-5-2/);
  });
}

test('a worker self-escalation also steps one tier from the model it runs on', async (t) => {
  const { card, send } = await floor(t);
  send('w1', { to: 'harness', act: 'task-patch', body: { id: 'c', escalate: { reason: 'beyond me' } } });
  assert.equal(card().escalation.tier, 'strong');
  assert.match(card().notes, /escalated by w1 from claude-sonnet-5-5 to claude-opus-5-5 \(Strong\): beyond me/);
  assert.equal(firstPick(card()).pick.entry.model, 'claude-opus-5-5');
});

test('a legacy escalation with no step has expired: a hard card walks its normal strong tier, not top', () => {
  const c = { difficulty: 'hard', escalation: { reason: 'old', by: 'god', at: 'x', source: 'send-back' } };
  assert.equal(firstPick(c).pick.entry.model, OPUS.model);
});
