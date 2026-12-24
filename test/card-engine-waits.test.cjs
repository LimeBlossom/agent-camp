'use strict';

// A card with a set engine runs on that engine or waits. Seeded from 2026-12-23: at 12:30 the pool started
// wwr-wizard-staff-concepts-r2 on Claude while agy was marked out, and at 12:41 and 12:46 a respawn stayed on
// Claude with no model-pick row.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createAgentPicker, claudeFallback } = loadTs('src/main/agentPick.ts');
const { cardWalkFields, resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const { AgentSdkScheduler, sdkWakeModelFor } = loadTs('src/main/agentSdkScheduler.ts');
const { retryDownProbe } = loadTs('src/main/agyQuotaGauge.ts');

const NOW = Date.parse('2026-12-23T18:30:00Z');
const NEON = { provider: 'antigravity', model: 'gemini-4-neon-medium' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const NEON_LABEL = 'antigravity/gemini-4-neon-medium';
const TIERS = { top: [], strong: [OPUS], medium: [SONNET], light: [] };
// Kind code, which may fall back to Claude: the fallback must be passed over, not merely unavailable.
const CARD = { id: 'wwr-wizard-staff-concepts-r2', kind: 'code', difficulty: 'normal', engine: NEON_LABEL };
const DOWN = { error: 'agy did not reach its prompt (unknown)' };
const QUOTA = { quota: { at: 1, pools: [] } };

function rig(overrides = {}) {
  const state = { card: CARD, blocked: false, refusal: null, readings: {}, target: null, ...overrides };
  const rows = [];
  const ledger = [];
  const picker = createAgentPicker({
    now: () => NOW,
    nextCard: () => state.card,
    exclusion: (_id, e) => (e.provider === 'antigravity' ? state.refusal : null),
    walk: (_id, _step, card) => {
      const { step, difficulty, escalation } = cardWalkFields(card);
      return resolveAgentWalk({ tiers: TIERS, agentTier: 'medium', nowMs: NOW, difficulty, escalation, kind: step?.kind });
    },
    pin: () => null,
    usable: (_id, e) => !(e.provider === 'antigravity' && (state.blocked || state.refusal)),
    readings: () => state.readings,
    candidateOf: (_id, e) => ({ engine: e.provider === 'antigravity' ? 'agy' : 'claude', label: `${e.provider}/${e.model}`, blocked: false }),
    fallback: () => claudeFallback(TIERS),
    limitTarget: () => state.target,
    ledger: (row) => ledger.push(row),
    log: (row) => rows.push(row),
    reportPin: () => {}
  });
  return { state, rows, ledger, choose: (current, extra = {}) => picker.choose({ agentId: 'quaxly', isGod: false, current, ...extra }) };
}

function assertWaits(pick, row, why) {
  assert.equal(pick.entry, null, pick.reason);
  assert.equal(pick.quotaBlocked, true);
  assert.equal(pick.cardEngineWait, true);
  assert.match(pick.reason, /waiting for card engine antigravity\/gemini-4-neon-medium/);
  assert.equal(row.chosen, null);
  assert.equal(row.quotaBlocked, true);
  assert.equal(row.cardEngineSkipped.entry, NEON_LABEL);
  assert.equal(row.cardEngineSkipped.why, why);
  assert.equal(row.cardEngineSkipped.waits, true);
}

test('card engine out: the start waits, though Claude has room and a limit-switch target stands', () => {
  const r = rig({ blocked: true, target: SONNET });
  assertWaits(r.choose(SONNET), r.rows.at(-1), 'blocked');
  assert.ok(r.rows.at(-1).skipped.every((s) => s.why === 'card-engine'), 'the walk was not judged on balance');
});

test('card engine refused for the agent: the start waits and the row carries the reason', () => {
  const r = rig({ refusal: 'agy is not installed' });
  assertWaits(r.choose(SONNET), r.rows.at(-1), 'refused');
  assert.equal(r.rows.at(-1).cardEngineSkipped.detail, 'agy is not installed');
});

test('the wait names the engine\'s next known room, else its next check', () => {
  const known = rig({ blocked: true, readings: { agy: { percent: 100, roomAtMs: NOW + 40 * 60_000 } } });
  assert.match(known.choose(SONNET).reason, /next room in /);
  assert.match(rig({ blocked: true }).choose(SONNET).reason, /next room: when its next check passes/);
});

test('card engine back: the next start runs on it', () => {
  const r = rig({ blocked: true });
  r.choose(SONNET);
  r.state.blocked = false;
  assert.deepEqual(r.choose(SONNET).entry, NEON);
  assert.equal(r.rows.at(-1).assignmentReason, 'card-engine');
});

test('no card engine: the tier walk picks as before', () => {
  const r = rig({ blocked: true, card: { ...CARD, engine: undefined } });
  const pick = r.choose(undefined);
  assert.deepEqual(pick.entry, SONNET);
  assert.equal(pick.quotaBlocked, false);
  assert.equal('cardEngineSkipped' in r.rows.at(-1), false);
});

test('a card engine the hard step rules out still gives way to the strong walk, and the row says so', () => {
  const r = rig({ card: { ...CARD, difficulty: 'hard' } });
  assert.deepEqual(r.choose(undefined).entry, OPUS);
  assert.deepEqual(r.rows.at(-1).cardEngineSkipped, { entry: NEON_LABEL, why: 'hard-step', waits: false });
});

test('a respawn after a start made while the engine was out is not kept on Claude, and writes its own row', () => {
  const r = rig({ blocked: true });
  r.choose(SONNET);
  r.state.blocked = false;
  r.state.card = { ...CARD, id: 'wwr-wasp-turnarounds' };
  const pick = r.choose(SONNET);
  assert.equal(pick.kept, false, 'the earlier pick must not be kept for a card with a set engine');
  assert.deepEqual(pick.entry, NEON);
  assert.equal(r.rows.length, 2, 'one model-pick row per start');
  assert.equal(r.ledger.some((row) => row.kind === 'agent-pick-kept'), false);
});

test('an engine set while the worker has a live session applies at its next fresh start, or waits', () => {
  const r = rig({ card: { ...CARD, engine: undefined } });
  assert.deepEqual(r.choose(undefined).entry, SONNET);
  r.state.card = CARD;
  assert.deepEqual(r.choose(SONNET, { live: true }).entry, SONNET, 'the live session keeps its model');
  r.state.blocked = true;
  assertWaits(r.choose(SONNET), r.rows.at(-1), 'blocked');
  r.state.blocked = false;
  assert.deepEqual(r.choose(SONNET).entry, NEON);
});

test('a headless wake picks for its own lead card, not the agent\'s next card', () => {
  const r = rig({ card: { ...CARD, engine: undefined } });
  const wake = (card) => sdkWakeModelFor('quaxly', {
    configured: () => 'claude-haiku-5-5', localOnly: () => false, roster: () => [], onError: (_id, e) => { throw e; },
    choose: (req) => r.choose(req.current, req)
  }, card);
  assert.equal(wake({ ...CARD, id: 'lead', engine: 'claude/claude-opus-5-5' }), OPUS.model);
  assert.equal(r.rows.at(-1).card, 'lead');
  assert.equal(wake(undefined), SONNET.model, 'with no lead card the next card decides');
});

test('a card engine check that throws holds the wake', async () => {
  let woken = 0;
  const logs = [];
  const s = new AgentSdkScheduler({
    enrolled: () => ['quaxly'], cwdOf: () => '/wt', tasks: () => [{ ...CARD, assignee: 'quaxly', status: 'todo' }], inbox: () => [],
    prompt: () => 'p', now: () => NOW, engineWait: () => { throw new Error('no roster'); }, pane: () => {}, log: (e) => logs.push(e),
    wake: async () => { woken += 1; return { ok: true, exit: 'done', text: '', turns: 1, resumed: false, dormant: false }; }
  });
  assert.deepEqual(await s.tick(), []);
  assert.equal(woken, 0);
  assert.match(logs.find((e) => e.kind === 'agent-sdk-engine-wait').reason, /no roster/);
});

/** A probe that returns `results` in order, and how often it ran. */
function probeOf(results) {
  const seen = [];
  return { seen, run: retryDownProbe(async (cwd) => { seen.push(cwd); return results[seen.length - 1]; }) };
}

test('one failed agy probe is tried again before it counts, and two in a row do count', async () => {
  const once = probeOf([DOWN, QUOTA]);
  assert.deepEqual(await once.run('/t'), QUOTA);
  assert.deepEqual(once.seen, ['/t', '/t']);
  const twice = probeOf([DOWN, DOWN]);
  assert.deepEqual(await twice.run('/t'), DOWN);
  assert.equal(twice.seen.length, 2);
});

test('a good probe, or an error from an agy that did start, is not tried again', async () => {
  for (const first of [QUOTA, { error: 'the /quota menu entry did not appear' }]) {
    const p = probeOf([first]);
    assert.deepEqual(await p.run('/t'), first);
    assert.equal(p.seen.length, 1);
  }
});

/** A scheduler for one worker whose cards with a set engine wait, and what each of its wakes was given. */
function sdkRig(tasks, inbox) {
  const wakes = [];
  const s = new AgentSdkScheduler({
    enrolled: () => ['quaxly'], cwdOf: () => '/wt', tasks: () => tasks, inbox: () => inbox, now: () => NOW,
    stateVersion: () => 'unchanged', pane: () => {}, log: () => {},
    engineWait: (_id, card) => (card?.engine ? 'card engine is out' : null),
    prompt: (_id, _pick, work) => JSON.stringify({ tasks: work.tasks.map((t) => t.id), messages: work.messages.map((m) => m.id) }),
    wake: async (req) => { wakes.push({ card: req.cardId, ...JSON.parse(req.prompt) }); return { ok: true, exit: 'done', text: '', turns: 1, resumed: false, dormant: false }; }
  });
  return { wakes, tick: () => s.tick() };
}
const open = (card) => ({ assignee: 'quaxly', status: 'todo', ...card });
const HELD = open(CARD);
const FREE = open({ id: 'free', kind: 'code' });
const MAIL = { id: 'm1', from: 'boss', act: 'inform', subject: 's' };

test('a card waiting on its set engine does not hold back the other cards or mail', async () => {
  const r = sdkRig([HELD, FREE], [MAIL]);
  await r.tick();
  assert.deepEqual(r.wakes, [{ card: 'free', tasks: ['free'], messages: ['m1'] }]);
});

test('mail is delivered while the only card waits on its set engine', async () => {
  const r = sdkRig([HELD], [MAIL]);
  await r.tick();
  assert.deepEqual(r.wakes, [{ card: undefined, tasks: [], messages: ['m1'] }]);
});

test('a rework for a waiting card stays queued while other work goes', async () => {
  const r = sdkRig([HELD, FREE], [{ id: 'rw', from: 'boss', act: 'request', rework: HELD.id, subject: 's' }, MAIL]);
  await r.tick();
  assert.deepEqual(r.wakes, [{ card: 'free', tasks: ['free'], messages: ['m1'] }]);
});

test('a wake with no card does not take its model from a card waiting on its engine', () => {
  const r = rig({ blocked: true });
  const model = sdkWakeModelFor('quaxly', {
    configured: () => 'claude-haiku-5-5', localOnly: () => false, roster: () => [], onError: (_id, e) => { throw e; },
    choose: (req) => r.choose(req.current, req),
    cardlessPick: () => ({ ...CARD, engine: undefined })
  });
  assert.equal(model, SONNET.model);
});
