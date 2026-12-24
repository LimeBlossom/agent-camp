'use strict';

// Card task-20261208144255-2410. Overnight 2026-12-08 03:30-07:00 CST Camp spent about 3.5 h nudging and restarting
// sessions that never answered. agy's CLI did not reach its prompt (agy-quota-probe ok:false at 04:02, 04:28, 04:58
// and 06:07 CST), yet model-pick chose agy 5 times; Codex sessions then sat with no model output for 17 picks.
// The Codex weekly limit itself was read on time: limit-hold was logged at 05:53:22 CST, the second the rollout
// reported it; the 04:23-05:35 codex sessions failed earlier for other reasons. The gap was a first-turn check. A session with no model
// output in a short first-turn window is an engine failure: the engine is held for that worker and the worker is
// re-picked, with no nudge. A failed agy probe holds every agy engine until a probe passes. Each outage is one
// engine-unavailable line per engine.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource: readIndexSource } = require('../test-support/main-source.cjs');

const { codexLimitHit, isExhausted } = loadTs('src/main/providerLimits.ts');
const { codexActivityFromTail } = loadTs('src/main/codexUsage.ts');
const { NO_PROGRESS_MS } = loadTs('src/main/quotaWatch.ts');
const { SPAWN_STALL_DEFAULT_MIN } = loadTs('src/main/spawnStall.ts');
const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const { redactSecrets } = loadTs('src/main/hiveTypes.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const { engineFor } = loadTs('src/main/engineChoice.ts');
const { entryLabel } = loadTs('src/shared/modelEntry.ts');

// Loaded per test, so the Codex fixture pins below run before the module exists.
const outage = () => loadTs('src/main/engineOutage.ts');

const fixture = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8');
const MIN = 60_000;
const T0 = Date.parse('2026-12-08T10:02:00.000Z'); // 04:02 CST, the first failed agy probe
const AGY_DOWN = { kind: 'agy-quota-probe', ok: false, error: 'agy did not reach its prompt (unknown)', failures: 1, lastOk: '2026-12-08T09:57:00.236Z' };
const AGY_UP = { kind: 'agy-quota-probe', ok: true, after: 'agy did not reach its prompt (unknown)' };
const tokens = (a) => (a ? a.input + a.output + a.cacheRead : 0);

// ---- Work 1: the Codex first turn, from real rollouts -------------------------------------------------------------

test('a Codex run that hits its limit on its first turn is read from that turn (real rollout shape)', () => {
  const text = fixture('codex-rollout-first-turn-limit.jsonl');
  const hit = codexLimitHit(text);
  assert.ok(hit, 'task_complete with usage_limit_exceeded is a limit hit');
  assert.equal(hit.atMs, Date.parse('2026-11-26T18:45:47.388Z'));
  assert.ok(hit.resetAtMs > hit.atMs, 'the reset time comes from "try again at 12:57 PM"');
  const reset = new Date(hit.resetAtMs);
  assert.deepEqual([reset.getHours(), reset.getMinutes()], [12, 57]);
  assert.equal(tokens(codexActivityFromTail(text, 0)), 0, 'the refused turn produced no model output (token_count info is null)');
});

test('a silent Codex first turn (session_meta and task_started, nothing after) is no limit and no model output', () => {
  const text = fixture('codex-rollout-first-turn-silent.jsonl');
  assert.equal(codexLimitHit(text), null);
  assert.equal(tokens(codexActivityFromTail(text, 0)), 0);
});

test('both first-turn shapes are settled inside the first-turn window, not at the 10-minute nudge', () => {
  const { FirstTurnWatch, FIRST_TURN_MS } = outage();
  const at = Date.parse('2026-12-08T10:51:51.931Z');
  const silent = new FirstTurnWatch();
  // No token output means model activity never moved past the session start.
  assert.equal(silent.check('bulbasaur', { sessionAtMs: at, activityAt: 0, nowMs: at + FIRST_TURN_MS, pending: true, isBoss: false, quotaBlocked: false }), 'failed');
  // A first-turn limit hit is already held by the limit beat (quotaBlocked): the limit path owns it, no second restart.
  const limited = new FirstTurnWatch();
  assert.equal(limited.check('quaxly', { sessionAtMs: at, activityAt: 0, nowMs: at + FIRST_TURN_MS, pending: true, isBoss: false, quotaBlocked: true }), null);
  assert.ok(FIRST_TURN_MS < NO_PROGRESS_MS);
});

// ---- Work 2: the first-turn window --------------------------------------------------------------------------------

test('the first-turn window is short: past the spawn stall, at most half the 10-minute nudge rung', () => {
  const { FIRST_TURN_MS } = outage();
  assert.ok(FIRST_TURN_MS > SPAWN_STALL_DEFAULT_MIN * MIN, 'the spawn-stall watch (no SessionStart) settles first');
  assert.ok(FIRST_TURN_MS <= NO_PROGRESS_MS / 2, 'well before the nudge rung');
});

test('FirstTurnWatch: no model activity by the window is one failure per session', () => {
  const { FirstTurnWatch, FIRST_TURN_MS } = outage();
  const w = new FirstTurnWatch();
  const facts = (nowMs, extra = {}) => ({ sessionAtMs: T0, activityAt: T0 - 30 * MIN, nowMs, pending: true, isBoss: false, quotaBlocked: false, ...extra });
  assert.equal(w.check('bulbasaur', facts(T0 + FIRST_TURN_MS - 1)), null, 'not before the window');
  assert.equal(w.check('bulbasaur', facts(T0 + FIRST_TURN_MS)), 'failed');
  assert.equal(w.check('bulbasaur', facts(T0 + FIRST_TURN_MS + MIN)), null, 'once per session');
  // A fresh session re-arms the watch.
  const s2 = T0 + 10 * MIN;
  assert.equal(w.check('bulbasaur', facts(s2 + FIRST_TURN_MS, { sessionAtMs: s2 })), 'failed');
});

test('FirstTurnWatch: activity after the start is an answer, reported once; the start itself is not activity', () => {
  const { FirstTurnWatch, FIRST_TURN_MS } = outage();
  const w = new FirstTurnWatch();
  const base = { sessionAtMs: T0, nowMs: T0 + MIN, pending: true, isBoss: false, quotaBlocked: false };
  // The ladder floors a fresh session's activity at its start; that floor is not model output.
  assert.equal(w.check('a', { ...base, activityAt: T0 }), null);
  assert.equal(w.check('a', { ...base, activityAt: T0 + 20_000 }), 'answered');
  assert.equal(w.check('a', { ...base, activityAt: T0 + 20_000, nowMs: T0 + 2 * MIN }), null);
  assert.equal(w.check('a', { ...base, activityAt: T0 + 20_000, nowMs: T0 + FIRST_TURN_MS + MIN }), null, 'an answered session never fails its first turn');
});

test('FirstTurnWatch: the Boss, a worker with no pending work and a limit-held worker never fail the first turn', () => {
  const { FirstTurnWatch, FIRST_TURN_MS } = outage();
  const w = new FirstTurnWatch();
  const at = T0 + FIRST_TURN_MS;
  const base = { sessionAtMs: T0, activityAt: 0, nowMs: at, pending: true, isBoss: false, quotaBlocked: false };
  assert.equal(w.check('god', { ...base, isBoss: true }), null);
  assert.equal(w.check('idle', { ...base, pending: false }), null);
  assert.equal(w.check('idle', { ...base, nowMs: at + MIN }), null, 'the first turn is judged once, at the window');
  assert.equal(w.check('held', { ...base, quotaBlocked: true }), null);
});

test('EngineOutages: a first-turn failure holds that engine for that worker only, for ENGINE_FAILURE_HOLD_MS', () => {
  const { EngineOutages, ENGINE_FAILURE_HOLD_MS } = outage();
  const o = new EngineOutages({ log: () => {} });
  o.workerFailed('bulbasaur', 'codex', 'no model output in the first turn', T0);
  assert.equal(o.blocks('bulbasaur', 'codex', T0 + MIN), true);
  assert.equal(o.blocks('charmander', 'codex', T0 + MIN), false, 'another worker may still run codex');
  assert.equal(o.blocks('bulbasaur', 'claude', T0 + MIN), false);
  assert.equal(o.blocks('bulbasaur', 'codex', T0 + ENGINE_FAILURE_HOLD_MS), false, 'the hold ends');
  assert.ok(ENGINE_FAILURE_HOLD_MS >= 15 * MIN, 'long enough to outlast a re-pick or two');
});

test('EngineOutages: a worker with no other engine to go to is not held (12-23 03:23: 28 min idle on a Claude-only walk)', () => {
  const { EngineOutages } = outage();
  const engines = { grookey: ['claude'], quaxly: ['claude', 'codex'] };
  const o = new EngineOutages({ log: () => {}, usableEngines: (id) => engines[id] });
  o.workerFailed('grookey', 'claude', 'Spawned but no SessionStart in 3 min', T0);
  o.workerFailed('quaxly', 'claude', 'Spawned but no SessionStart in 3 min', T0);
  assert.equal(o.blocks('grookey', 'claude', T0 + MIN), false, 'nowhere else to go: start it again');
  assert.equal(o.blocks('quaxly', 'claude', T0 + MIN), true, 'codex is free, so it goes there');
  o.workerFailed('quaxly', 'codex', 'no model output in the first turn', T0 + MIN);
  assert.equal(o.blocks('quaxly', 'claude', T0 + 2 * MIN), false, 'both held: neither hold leaves it idle');
  assert.equal(o.blocks('quaxly', 'codex', T0 + 2 * MIN), false);
  o.workerFailed('grookey', 'agy', 'no model output in the first turn', T0);
  assert.equal(o.blocks('grookey', 'agy', T0 + MIN), true, 'the shared agy breaker still holds');
});

test('EngineOutages: a silent agy session holds every agy engine, for all workers (one CLI behind both)', () => {
  const { EngineOutages } = outage();
  const o = new EngineOutages({ log: () => {} });
  o.workerFailed('grookey', 'agy', 'no model output in the first turn', T0);
  for (const e of ['agy', 'agy-claude']) assert.equal(o.blocks('grookey', e, T0 + MIN), true, e);
  assert.equal(o.blocks('grookey', 'codex', T0 + MIN), false);
  assert.equal(o.blocks('quaxly', 'agy', T0 + MIN), true, 'agy is one CLI: the failure holds it for every worker (test/engine-breaker.test.cjs)');
});

// ---- Work 3: a failed agy probe -----------------------------------------------------------------------------------

test('agyProbeEngineDown: only a probe that could not start agy or reach its prompt says the CLI is down', () => {
  const { agyProbeEngineDown } = outage();
  assert.equal(agyProbeEngineDown('agy did not reach its prompt (unknown)'), true);
  assert.equal(agyProbeEngineDown('agy did not reach its prompt (menu-exit)'), true);
  assert.equal(agyProbeEngineDown('could not start agy (spawn ENOENT)'), true);
  // agy started; the probe could not read its panel, or never ran.
  for (const e of [null, 'agy asked to trust its folder', 'the /quota menu entry did not appear', 'the quota panel did not show both pools', 'no folder agy already trusts']) {
    assert.equal(agyProbeEngineDown(e), false, String(e));
  }
});

test('EngineOutages: a failed agy probe holds every agy engine for every agent until a later probe passes', () => {
  const { EngineOutages } = outage();
  const o = new EngineOutages({ log: () => {} });
  o.agyProbe(AGY_DOWN, T0);
  for (const id of ['bulbasaur', 'god']) {
    for (const e of ['agy', 'agy-claude']) assert.equal(o.blocks(id, e, T0 + MIN), true, id + ' ' + e);
    assert.equal(o.blocks(id, 'codex', T0 + MIN), false);
    assert.equal(o.blocks(id, 'claude', T0 + MIN), false);
  }
  assert.equal(o.blocks('bulbasaur', 'agy', T0 + 60 * MIN), true, 'no timeout: only a passing probe lifts it');
  o.agyProbe(AGY_UP, T0 + 10 * MIN);
  assert.equal(o.blocks('bulbasaur', 'agy', T0 + 10 * MIN), false);
});

test('EngineOutages: a probe error from a reachable agy, or a probe that changed to one, does not hold agy', () => {
  const { EngineOutages } = outage();
  const o = new EngineOutages({ log: () => {} });
  o.agyProbe({ kind: 'agy-quota-probe', ok: false, error: 'the quota panel did not show both pools', failures: 1, lastOk: null }, T0);
  assert.equal(o.blocks('bulbasaur', 'agy', T0), false);
  o.agyProbe(AGY_DOWN, T0 + MIN);
  assert.equal(o.blocks('bulbasaur', 'agy', T0 + MIN), true);
  o.agyProbe({ kind: 'agy-quota-probe', ok: false, error: 'agy asked to trust its folder', failures: 2, lastOk: null }, T0 + 2 * MIN);
  assert.equal(o.blocks('bulbasaur', 'agy', T0 + 2 * MIN), false, 'the latest probe reached agy');
});

// ---- Work 4: one engine-unavailable line per engine per outage ----------------------------------------------------

test('engine-unavailable: one line per engine per outage, however many workers fail on it', () => {
  const { EngineOutages } = outage();
  const rows = [];
  const o = new EngineOutages({ log: (r) => rows.push(r) });
  const unavailable = (engine) => rows.filter((r) => r.kind === 'engine-unavailable' && r.engine === engine);
  o.workerFailed('bulbasaur', 'codex', 'no model output in the first turn', T0);
  o.workerFailed('charmander', 'codex', 'no model output in the first turn', T0 + MIN);
  o.workerFailed('quaxly', 'codex', 'no SessionStart in 3 min', T0 + 2 * MIN);
  assert.equal(unavailable('codex').length, 1);
  assert.equal(unavailable('codex')[0].agentId, 'bulbasaur');
  assert.match(unavailable('codex')[0].reason, /first turn/);
  // A session that answers on codex ends the outage; the next failure is a new one.
  o.answered('codex', T0 + 10 * MIN);
  o.workerFailed('grookey', 'codex', 'no model output in the first turn', T0 + 20 * MIN);
  assert.equal(unavailable('codex').length, 2);
});

test('engine-unavailable: a failed agy probe logs each agy engine once until a probe passes', () => {
  const { EngineOutages } = outage();
  const rows = [];
  const o = new EngineOutages({ log: (r) => rows.push(r) });
  const agyRows = () => rows.filter((r) => r.kind === 'engine-unavailable' && String(r.engine).startsWith('agy'));
  o.agyProbe(AGY_DOWN, T0);
  assert.deepEqual(agyRows().map((r) => r.engine).sort(), ['agy', 'agy-claude']);
  assert.match(agyRows()[0].reason, /did not reach its prompt/);
  o.agyProbe({ ...AGY_DOWN, error: 'could not start agy (spawn EAGAIN)', failures: 2 }, T0 + 5 * MIN);
  o.workerFailed('grookey', 'agy', 'no model output in the first turn', T0 + 6 * MIN);
  assert.equal(agyRows().length, 2, 'still the same outage');
  o.agyProbe(AGY_UP, T0 + 10 * MIN);
  o.agyProbe(AGY_DOWN, T0 + 26 * MIN);
  assert.equal(agyRows().length, 4, 'the next outage logs again');
});

// ---- The night of 12-08, through the real picker ------------------------------------------------------------------

test('overnight replay: picks skip a down agy and a silent codex with why "hold", tier order unchanged', () => {
  const { EngineOutages, FirstTurnWatch, FIRST_TURN_MS } = outage();
  const rows = [];
  const o = new EngineOutages({ log: (r) => rows.push(r) });
  let now = T0;
  const picks = [];
  const tiers = { top: [], strong: [
    { provider: 'antigravity', model: 'gemini-4-neon-medium' },
    { provider: 'codex', model: 'gpt-6.2-sol' },
    { provider: 'claude', model: 'claude-opus-5-5' }
  ], medium: [], light: [] };
  const held = (id, e) => o.blocks(id, engineFor(e.provider, e.model), now);
  const picker = createAgentPicker({
    now: () => now,
    nextCard: () => ({ id: 'task-20261207181938-2281', title: 'tests', kind: 'code', status: 'todo', difficulty: 'hard' }),
    walk: () => resolveAgentWalk({ tiers, agentTier: 'strong', difficulty: 'hard', nowMs: now }),
    pin: () => null,
    usable: (id, e) => !held(id, e),
    readings: () => ({ agy: { percent: 10 }, 'agy-claude': { percent: 10 }, codex: { percent: 10 }, claude: { percent: 10 } }),
    candidateOf: (id, e) => ({ engine: engineFor(e.provider, e.model), label: entryLabel(e), blocked: held(id, e) }),
    ledger: () => {},
    log: (r) => picks.push(r),
    reportPin: () => {}
  });
  const choose = (agentId) => { const r = picker.choose({ agentId, isGod: false }); return r.entry ? entryLabel(r.entry) : null; };

  assert.equal(choose('bulbasaur'), 'antigravity/gemini-4-neon-medium', 'with agy up, the walk starts at agy');
  picker.forget('bulbasaur');

  // 04:02 CST the agy probe fails: no worker is sent to agy.
  o.agyProbe(AGY_DOWN, now);
  assert.equal(choose('bulbasaur'), 'codex/gpt-6.2-sol');
  const p1 = picks.at(-1);
  assert.deepEqual(p1.skipped.map((s) => [s.entry, s.why]), [['antigravity/gemini-4-neon-medium', 'hold']]);
  const order = picks[0].tiers;
  assert.deepEqual(p1.tiers, order, 'tier order is unchanged');

  // The codex session gives no model output in the first-turn window: held for bulbasaur, re-picked.
  const watch = new FirstTurnWatch();
  const sessionAt = now;
  now += FIRST_TURN_MS;
  assert.equal(watch.check('bulbasaur', { sessionAtMs: sessionAt, activityAt: 0, nowMs: now, pending: true, isBoss: false, quotaBlocked: false }), 'failed');
  o.workerFailed('bulbasaur', 'codex', 'no model output in the first turn', now);
  assert.equal(choose('bulbasaur'), 'claude/claude-opus-5-5', 'the memo on codex is not kept once codex is held');
  assert.deepEqual(picks.at(-1).skipped.map((s) => s.why), ['hold', 'hold']);
  assert.equal(choose('charmander'), 'codex/gpt-6.2-sol', 'codex is held for bulbasaur, not for the floor');

  // 04:12 CST a probe passes: agy is pickable again.
  now += 5 * MIN;
  o.agyProbe(AGY_UP, now);
  picker.forget('bulbasaur');
  assert.equal(choose('bulbasaur'), 'antigravity/gemini-4-neon-medium');

  const lines = rows.filter((r) => r.kind === 'engine-unavailable').map((r) => r.engine).sort();
  assert.deepEqual(lines, ['agy', 'agy-claude', 'codex']);
});

// ---- Wiring in src/main/index.ts ----------------------------------------------------------------------------------

const indexSource = readIndexSource();
const indexAst = ts.createSourceFile('index.ts', indexSource, ts.ScriptTarget.Latest, true);
const fnNode = (name) => indexAst.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name);
function nodes(pred) {
  const out = [];
  const walk = (n) => { if (pred(n)) out.push(n); ts.forEachChild(n, walk); };
  walk(indexAst);
  return out;
}
function extract(names, bindings) {
  const bodies = names.map((name) => {
    const node = fnNode(name);
    assert.ok(node, 'production function ' + name + ' exists in src/main/index.ts');
    return node.getText(indexAst);
  }).join('\n');
  // Module state the extracted bodies read; a test overrides what it cares about.
  bindings = { modelGrowthAt: new Map(), limitRosterAgents: () => ({ live: [], dormant: [] }), spawnStallWatch: { starting: () => false, readyAt: () => undefined }, ...bindings };
  const compiled = ts.transpileModule(bodies, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  return new Function(...Object.keys(bindings), compiled + '\nreturn { ' + names.join(', ') + ' };')(...Object.values(bindings));
}

test('index.ts: candidateFor and pinUsable read the engine holds (model-pick shows "hold", pins and memos yield)', () => {
  const { EngineOutages } = outage();
  const engineOutages = new EngineOutages({ log: () => {} });
  const fns = extract(['refusedEntry', 'candidateFor', 'pinUsable'], {
    engineOutages,
    engineFor, entryLabel, isExhausted,
    ensureRefusalsLoaded: () => {},
    agyRefusals: { active: () => undefined, forAgent: () => undefined },
    agyTrustWatch: { isFailed: () => false },
    limitHits: new Map(),
    restoredAt: new Map(),
    localDown: () => false,
    exclusionFor: () => () => false,
    exhaustedEngines: () => ({})
  });
  const codex = { provider: 'codex', model: 'gpt-6.2-sol' };
  const neon = { provider: 'antigravity', model: 'gemini-4-neon-medium' };
  const now = Date.now();
  assert.equal(fns.candidateFor(codex, 'bulbasaur').blocked, false);
  engineOutages.workerFailed('bulbasaur', 'codex', 'no model output in the first turn', now);
  assert.equal(fns.candidateFor(codex, 'bulbasaur').blocked, true);
  assert.equal(fns.candidateFor(codex, 'charmander').blocked, false);
  assert.equal(fns.pinUsable('bulbasaur', false, codex, now), false, 'a pin to a held engine is not usable');
  assert.equal(fns.pinUsable('charmander', false, codex, now), true);
  engineOutages.agyProbe(AGY_DOWN, now);
  assert.equal(fns.candidateFor(neon, 'charmander').blocked, true);
  assert.equal(fns.pinUsable('god', true, neon, now), false);
});

test('index.ts: engineFailed holds the engine, clears the stall ladder and restarts with a fresh pick, without a nudge', () => {
  const { EngineOutages } = outage();
  const engineOutages = new EngineOutages({ log: () => {} });
  const calls = { cleared: [], restarts: [], nudges: [] };
  const fns = extract(['engineAnsweredSince', 'engineFailed'], {
    engineOutages,
    stallLadder: { clear: (id) => calls.cleared.push(id) },
    agentRestarter: { restart: (god, opts) => { calls.restarts.push({ god, ...opts }); return Promise.resolve(); } },
    hive: { registry: () => ({ godId: 'god', agents: {} }), appendLog: () => {} },
    nudgeStalled: (...a) => calls.nudges.push(a),
    sendTodoNudge: (...a) => calls.nudges.push(a),
    console
  });
  const now = Date.now();
  fns.engineFailed('bulbasaur', 'codex', 'no model output in the first turn', now);
  assert.equal(engineOutages.blocks('bulbasaur', 'codex', now + MIN), true);
  assert.deepEqual(calls.cleared, ['bulbasaur']);
  assert.equal(calls.restarts.length, 1);
  assert.equal(calls.restarts[0].god, 'god');
  assert.equal(calls.restarts[0].agentId, 'bulbasaur');
  assert.equal(calls.restarts[0].force, true);
  assert.match(calls.restarts[0].reason, /codex/);
  assert.equal(calls.nudges.length, 0);
});

test('index.ts: the spawn-stall restart (no SessionStart) is an engine failure too', () => {
  const watch = nodes((n) => ts.isNewExpression(n) && n.expression.getText(indexAst) === 'SpawnStallWatch')[0];
  assert.ok(watch, 'new SpawnStallWatch(...) exists');
  const deps = watch.arguments[0];
  const restart = deps.properties.find((p) => p.name?.getText(indexAst) === 'restart');
  assert.ok(restart, 'SpawnStallWatch deps have restart');
  assert.match(restart.getText(indexAst), /engineFailed\(/, 'a CLI that never reached SessionStart holds its engine before the re-pick');
});

test('index.ts: the beat checks first turns before the stall ladder climbs', () => {
  const beat = fnNode('limitBeat');
  assert.ok(beat, 'limitBeat exists');
  const text = beat.getText(indexAst);
  const first = text.indexOf('checkFirstTurns(');
  const ladder = text.indexOf('runStallLadderBeat(');
  assert.ok(first >= 0, 'limitBeat calls checkFirstTurns');
  assert.ok(ladder > first, 'checkFirstTurns runs before runStallLadderBeat, so a failed first turn is never nudged');
});

test('index.ts: each agy probe outcome reaches the engine holds', () => {
  const call = nodes((n) => ts.isCallExpression(n) && n.expression.getText(indexAst) === 'initAgyQuota')[0];
  assert.ok(call, 'initAgyQuota(...) is called');
  assert.match(call.arguments[1].getText(indexAst), /engineOutages\.agyProbe\(/);
});

// ---- checkFirstTurns: which sessions, which activity source (index.ts body, run with stub bindings) ----------------

function firstTurnHarness({ walk = ['codex', 'claude'], usage = undefined, held = false, switching = false, starting = false, peer = false } = {}) {
  const { EngineOutages, FirstTurnWatch, FIRST_TURN_MS } = outage();
  const { startupHasUsage } = loadTs('src/main/quotaWatch.ts');
  const rows = [];
  const restarts = [];
  const evidence = [];
  const answered = [];
  const engineOutages = new EngineOutages({ log: (r) => rows.push(r) });
  const realAnswered = engineOutages.answered.bind(engineOutages);
  engineOutages.answered = (e, n) => { answered.push(e); realAnswered(e, n); };
  const entries = { codex: { provider: 'codex', model: 'gpt-6.2-sol' }, claude: { provider: 'claude', model: 'claude-opus-5-5' } };
  const live = [
    { id: 'bulbasaur', isGod: false, tier: 'strong', current: entries.codex },
    { id: 'god', isGod: true, tier: 'strong', current: entries.claude }
  ];
  const sample = { current: usage };
  const fns = extract(['modelActivityAt', 'engineAnsweredSince', 'engineFailed', 'checkFirstTurns'], {
    hive: {
      registry: () => ({ godId: 'god', agents: { bulbasaur: { provider: 'codex', sessionId: 's1' }, god: { provider: 'claude', isGod: true } } }),
      tasks: () => ({}), inbox: () => [], appendLog: (r) => rows.push(r)
    },
    spawnStallWatch: { starting: () => starting, readyAt: () => undefined },
    liveSessions: new Map([['bulbasaur', { atMs: T0, provider: 'codex', cwd: '/w' }], ['god', { atMs: T0, provider: 'claude', cwd: '/g' }]]),
    firstTurnWatch: new FirstTurnWatch(),
    closingTime: { isActive: () => false },
    readConfig: () => ({}),
    telemetry: { snapshot: () => ({ usage: [] }) },
    offTranscriptUsage: (id) => (id === 'bulbasaur' ? sample.current : undefined),
    startupHasUsage, engineFor, FIRST_TURN_MS,
    modelActivity: new Map(),
    noProgressPendingWork: () => ({ taskIds: ['task-1'], messageIds: [] }),
    campHeldCardIds: () => new Set(),
    checkpointRestarts: new Set(),
    tasksOf: () => [],
    unityBroker: { waitingCardIds: () => new Set() },
    switchingHeld: (id) => switching && id === 'bulbasaur',
    quotaBlockedFor: (id) => held && id === 'bulbasaur',
    exhaustedEngines: () => ({}),
    engineOutages,
    saveFirstTurnEvidence: (agentId, engine, reason) => evidence.push({ agentId, engine, reason }),
    agentWalk: () => ({ walk: walk.map((e) => ({ entry: entries[e] })) }),
    stallLadder: { clear: () => {} },
    agentRestarter: { restart: (god, opts) => { restarts.push({ god, ...opts }); return Promise.resolve(); } },
    // `peer`: another codex session whose tokens rose after the silent one started.
    limitRosterAgents: () => ({ live: peer ? [{ id: 'ivysaur', current: entries.codex }] : [], dormant: [] }),
    modelGrowthAt: new Map(peer ? [['ivysaur', T0 + MIN]] : []),
    console
  });
  const beat = (nowMs) => fns.checkFirstTurns(live, nowMs);
  return { beat, rows, restarts, evidence, answered, engineOutages, sample, FIRST_TURN_MS };
}
const codexSample = (ts, tokens) => ({ ts, input: tokens, output: 0, cacheRead: 0, cacheCreation: 0 });

test('checkFirstTurns: only a worker with pending work, no switch and no quota block claims the trial slot', () => {
  const { EngineOutages, FirstTurnWatch, FIRST_TURN_MS, ENGINE_FAILURE_HOLD_MS } = outage();
  const { startupHasUsage } = loadTs('src/main/quotaWatch.ts');
  const engineOutages = new EngineOutages({ log: () => {} });
  engineOutages.workerFailed('tepig', 'agy', 'no model output', T0);
  const now = T0 + ENGINE_FAILURE_HOLD_MS + MIN;
  const agy = { provider: 'antigravity', model: 'gemini-4-hydrogen-medium' };
  assert.equal(engineFor(agy.provider, agy.model), 'agy');
  const ids = ['idle', 'quota', 'switching', 'ready'];
  const live = ids.map((id) => ({ id, isGod: false, tier: 'medium', current: agy }));
  const sessions = new Map(ids.map((id) => [id, { atMs: now - 1000, provider: 'antigravity', cwd: '/w' }]));
  const fns = extract(['modelActivityAt', 'engineAnsweredSince', 'engineFailed', 'checkFirstTurns'], {
    hive: {
      registry: () => ({ godId: 'god', agents: Object.fromEntries(ids.map((id) => [id, { provider: 'antigravity', sessionId: id }])) }),
      tasks: () => ({}), inbox: () => [], appendLog: () => {}
    },
    liveSessions: sessions,
    firstTurnWatch: new FirstTurnWatch(),
    closingTime: { isActive: () => false },
    readConfig: () => ({}),
    telemetry: { snapshot: () => ({ usage: [] }) },
    offTranscriptUsage: () => undefined,
    startupHasUsage, engineFor, FIRST_TURN_MS,
    modelActivity: new Map(),
    noProgressPendingWork: (id) => (id === 'idle' ? null : { taskIds: ['task-1'], messageIds: [] }),
    campHeldCardIds: () => new Set(),
    checkpointRestarts: new Set(),
    tasksOf: () => [],
    unityBroker: { waitingCardIds: () => new Set() },
    switchingHeld: (id) => id === 'switching',
    quotaBlockedFor: (id) => id === 'quota',
    exhaustedEngines: () => ({}),
    engineOutages,
    agentWalk: () => ({ walk: [{ entry: agy }] }),
    stallLadder: { clear: () => {} },
    agentRestarter: { restart: () => Promise.resolve() },
    console
  });
  fns.checkFirstTurns(live.slice(0, 3), now);
  assert.equal(engineOutages.blocks('other', 'agy', now), false, 'idle, quota-blocked and switching workers leave the slot open');
  fns.checkFirstTurns(live, now);
  assert.equal(engineOutages.blocks('other', 'agy', now), true, 'the eligible worker took it');
  assert.equal(engineOutages.blocks('ready', 'agy', now), false, 'the holder itself is not blocked');
  for (const id of ['idle', 'quota', 'switching']) assert.equal(engineOutages.blocks(id, 'agy', now), true, id + ' is blocked behind the holder');
});

test('checkFirstTurns: a silent worker with a card fails at the window, once, onto another engine; the Boss never does', () => {
  const h = firstTurnHarness({ usage: codexSample(T0 + 1000, 0) });
  h.beat(T0 + MIN);
  h.beat(T0 + h.FIRST_TURN_MS - 1);
  assert.equal(h.restarts.length, 0, 'not before the window');
  h.beat(T0 + h.FIRST_TURN_MS);
  assert.equal(h.restarts.length, 1);
  assert.deepEqual(h.evidence.map((e) => [e.agentId, e.engine]), [['bulbasaur', 'codex']], 'the dead launch screen is kept once, before the restart');
  assert.equal(h.restarts[0].agentId, 'bulbasaur', 'the silent Boss is left to its own ladder');
  assert.match(h.restarts[0].reason, /codex/);
  assert.equal(h.engineOutages.blocks('bulbasaur', 'codex', T0 + h.FIRST_TURN_MS + MIN), true);
  assert.deepEqual(h.rows.filter((r) => r.kind === 'engine-unavailable').map((r) => r.engine), ['codex']);
  h.beat(T0 + h.FIRST_TURN_MS + MIN);
  assert.equal(h.restarts.length, 1, 'one failure per session');
});

test('saveFirstTurnEvidence: real function writes the 20KB screen tail with a header, logs the file, and swallows failures', () => {
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ftev-'));
  fs.mkdirSync(path.join(root, 'agents', 'bulbasaur'), { recursive: true });
  const rows = [];
  let scrollback = 'HEAD' + 'x'.repeat(30_000) + 'TAIL';
  const bind = (over = {}) => extract(['saveFirstTurnEvidence'], {
    hive: { root: () => root, appendLog: (r) => rows.push(r) },
    ptyForAgent: (id) => (id === 'bulbasaur' ? 'pty1' : undefined),
    ptyManager: { scrollback: () => scrollback },
    writeFileSync: fs.writeFileSync, join: path.join, redactSecrets,
    FIRST_TURN_EVIDENCE_BYTES: 20_000, console: { warn() {} }, ...over
  }).saveFirstTurnEvidence;
  bind()('bulbasaur', 'agy', 'no output', 1234);
  const file = path.join(root, 'agents', 'bulbasaur', 'first-turn-stall-1234.txt');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^agent bulbasaur engine agy: no output\n--- scrollback \(raw, tail\) ---\n/);
  const screen = text.split('--- scrollback (raw, tail) ---\n')[1];
  assert.equal(screen.length, 20_000);
  assert.ok(screen.endsWith('TAIL') && !screen.includes('HEAD'));
  assert.deepEqual(rows, [{ kind: 'first-turn-evidence', agentId: 'bulbasaur', engine: 'agy', file }]);
  scrollback = 'auth failed sk-ant-abcdefghijklmnopqrstuvwxyz0123456789 and ghp_abcdefghijklmnopqrstuvwxyz0123456789 end';
  bind()('bulbasaur', 'agy', 'r', 5);
  const red = fs.readFileSync(path.join(root, 'agents', 'bulbasaur', 'first-turn-stall-5.txt'), 'utf8');
  assert.ok(!/sk-ant-abcdef|ghp_abcdef/.test(red) && red.includes('[redacted]'));
  rows.pop();
  scrollback = 'HEAD' + 'x'.repeat(30_000) + 'TAIL';
  bind()('ghost', 'agy', 'r', 1);
  assert.equal(rows.length, 1);
  assert.doesNotThrow(() => bind({ writeFileSync: () => { throw new Error('disk'); } })('bulbasaur', undefined, 'r', 2));
  assert.equal(rows.length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('checkFirstTurns: token output after the start is an answer; an off-transcript sample from the last session is not', () => {
  const ok = firstTurnHarness({ usage: codexSample(T0 + 20_000, 1200) });
  ok.beat(T0 + MIN);
  assert.deepEqual(ok.answered, ['codex']);
  ok.beat(T0 + ok.FIRST_TURN_MS);
  assert.equal(ok.restarts.length, 0);
  // The rollout read still belongs to the previous session (ts before this one started): no model output yet.
  const stale = firstTurnHarness({ usage: codexSample(T0 - 5 * MIN, 5000) });
  stale.beat(T0 + MIN);
  stale.beat(T0 + stale.FIRST_TURN_MS);
  assert.deepEqual(stale.answered, []);
  assert.equal(stale.restarts.length, 1);
});

test('checkFirstTurns: a limit-held worker is left to the limit path; with no other engine free the ladder keeps it', () => {
  const held = firstTurnHarness({ held: true });
  held.beat(T0 + held.FIRST_TURN_MS);
  assert.equal(held.restarts.length, 0);
  assert.equal(held.engineOutages.blocks('bulbasaur', 'codex', T0 + held.FIRST_TURN_MS), false);
  const switching = firstTurnHarness({ switching: true });
  switching.beat(T0 + switching.FIRST_TURN_MS);
  assert.equal(switching.restarts.length, 0);
  assert.equal(switching.engineOutages.blocks('bulbasaur', 'codex', T0 + switching.FIRST_TURN_MS), false);
  const alone = firstTurnHarness({ walk: ['codex'] });
  alone.beat(T0 + alone.FIRST_TURN_MS);
  assert.equal(alone.restarts.length, 0, 'a restart would land on the same engine');
  assert.equal(alone.engineOutages.blocks('bulbasaur', 'codex', T0 + alone.FIRST_TURN_MS), true, 'the hold is still recorded');
  assert.ok(alone.rows.some((r) => r.kind === 'first-turn-failed' && r.restart === false));
});

// ---- one stalled start is not an outage while the engine answers others (12-23 03:19) -------------------------------

function hold(deps = {}) {
  const { EngineOutages } = outage();
  const rows = [];
  return { rows, o: new EngineOutages({ log: (r) => rows.push(r), ...deps }) };
}

test('a silent start on an engine that is answering others holds nothing; a silent engine is held', () => {
  const { o, rows } = hold();
  o.workerFailed('grookey', 'claude', 'no SessionStart', T0, { answering: true });
  assert.equal(o.blocks('grookey', 'claude', T0 + MIN), false);
  assert.deepEqual(rows.map((r) => r.kind), ['engine-hold-skipped']);
  o.workerFailed('grookey', 'claude', 'no SessionStart', T0, { answering: false });
  assert.equal(o.blocks('grookey', 'claude', T0 + MIN), true);
  assert.equal(rows.at(-1).kind, 'engine-unavailable');
});

test('a first turn is let off once per hold length, then the worker is held', () => {
  const { o } = hold();
  o.workerFailed('a', 'claude', 'silent', T0, { answering: true, once: true });
  o.workerFailed('a', 'claude', 'silent', T0 + MIN, { answering: true, once: true });
  assert.equal(o.blocks('a', 'claude', T0 + 2 * MIN), true);
  o.workerFailed('b', 'claude', 'silent', T0 + MIN, { answering: true, once: true });
  assert.equal(o.blocks('b', 'claude', T0 + 2 * MIN), false, 'counted per worker');
});

test('agy holds and breaks whatever else is answering', () => {
  const { o } = hold();
  o.workerFailed('a', 'agy', 'silent', T0, { answering: true });
  assert.equal(o.blocks('a', 'agy', T0 + MIN), true);
  assert.equal(o.blocks('other', 'agy-claude', T0 + MIN), true);
});

test('the hold length is read at each failure; the agy breaker cooldown is not it', () => {
  const { ENGINE_FAILURE_HOLD_MS } = outage();
  let holdMs = 2 * MIN;
  const { o } = hold({ holdMs: () => holdMs });
  o.workerFailed('a', 'claude', 'silent', T0);
  assert.equal(o.blocks('a', 'claude', T0 + MIN), true);
  assert.equal(o.blocks('a', 'claude', T0 + 3 * MIN), false);
  holdMs = 10 * MIN;
  o.workerFailed('a', 'claude', 'silent', T0);
  assert.equal(o.blocks('a', 'claude', T0 + 9 * MIN), true);
  o.workerFailed('b', 'agy', 'silent', T0);
  assert.equal(o.blocks('other', 'agy', T0 + ENGINE_FAILURE_HOLD_MS - MIN), true);
});

test('engineHoldMs is a timing: a bad value falls back to the default', () => {
  const { getTimings, DEFAULT_TIMINGS } = loadTs('src/main/timings.ts');
  const { ENGINE_FAILURE_HOLD_MS } = outage();
  assert.equal(DEFAULT_TIMINGS.engineHoldMs, ENGINE_FAILURE_HOLD_MS);
  assert.equal(getTimings({ timings: { engineHoldMs: 5 * MIN } }).engineHoldMs, 5 * MIN);
  for (const bad of ['5', -1, 0, NaN, 1e12]) assert.equal(getTimings({ timings: { engineHoldMs: bad } }).engineHoldMs, ENGINE_FAILURE_HOLD_MS, String(bad));
});

test('engineAnsweredSince: only another live session on that engine whose tokens rose after the start', () => {
  const growth = new Map();
  const fns = extract(['modelActivityAt', 'engineAnsweredSince'], {
    engineFor,
    modelActivity: new Map(),
    modelGrowthAt: growth,
    limitRosterAgents: () => ({ live: ['a', 'b', 'c'].map((id) => ({ id, current: id === 'c' ? { provider: 'codex', model: 'gpt-6.2-sol' } : { provider: 'claude', model: 'claude-opus-5-5' } })), dormant: [] })
  });
  fns.modelActivityAt('b', 500, T0 + MIN);
  assert.equal(fns.engineAnsweredSince('claude', 'a', T0), false, 'a first sighting of old tokens is not an answer');
  fns.modelActivityAt('b', 600, T0 + 2 * MIN);
  assert.equal(fns.engineAnsweredSince('claude', 'a', T0), true);
  assert.equal(fns.engineAnsweredSince('claude', 'a', T0 + 3 * MIN), false, 'not since the start');
  assert.equal(fns.engineAnsweredSince('claude', 'b', T0), false, 'its own output does not count');
  assert.equal(fns.engineAnsweredSince('claude', 'a', undefined), false);
  growth.clear();
  fns.modelActivityAt('c', 1, T0); fns.modelActivityAt('c', 2, T0 + 2 * MIN);
  assert.equal(fns.engineAnsweredSince('claude', 'a', T0), false, 'another engine does not count');
});

test('a 0 placeholder followed by an old transcript total is not an answer', () => {
  const fns = extract(['modelActivityAt', 'engineAnsweredSince'], {
    engineFor,
    modelActivity: new Map(),
    modelGrowthAt: new Map(),
    limitRosterAgents: () => ({ live: [{ id: 'b', current: { provider: 'claude', model: 'claude-opus-5-5' } }], dormant: [] })
  });
  fns.modelActivityAt('b', 0, T0);
  fns.modelActivityAt('b', 50000, T0 + MIN);
  assert.equal(fns.engineAnsweredSince('claude', 'a', T0), false, 'no usage sample yet, then the resumed total');
  fns.modelActivityAt('b', 0, T0 + 2 * MIN);
  fns.modelActivityAt('b', 50000, T0 + 3 * MIN);
  assert.equal(fns.engineAnsweredSince('claude', 'a', T0), false, 'a total that dropped to 0 and came back');
  fns.modelActivityAt('b', 50100, T0 + 4 * MIN);
  assert.equal(fns.engineAnsweredSince('claude', 'a', T0), true);
});

// Both checkFirstTurns paths: a restart onto another engine, and no other engine on the walk.
for (const walk of [['codex', 'claude'], ['codex']]) {
  test(`checkFirstTurns: a silent first turn holds no engine while another session on it answers (walk ${walk.join(',')})`, () => {
    for (const peer of [true, false]) {
      const h = firstTurnHarness({ walk, peer });
      const now = T0 + h.FIRST_TURN_MS + MIN;
      h.beat(now);
      assert.equal(h.evidence.length, 1, 'the first turn failed');
      assert.equal(h.engineOutages.blocks('bulbasaur', 'codex', now + MIN), !peer, 'peer answering: ' + peer);
    }
  });
}

test('the spawn-stall restart holds no engine while another session on it answers', () => {
  const watch = nodes((n) => ts.isNewExpression(n) && n.expression.getText(indexAst) === 'SpawnStallWatch')[0];
  const restart = watch.arguments[0].properties.find((p) => p.name?.getText(indexAst) === 'restart').initializer.getText(indexAst);
  const compiled = ts.transpileModule('const restart = ' + restart, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const spawnedAt = Date.now() - 3 * MIN;
  for (const [answeredAt, blocked] of [[spawnedAt + MIN, false], [spawnedAt - MIN, true]]) {
    const { EngineOutages } = outage();
    const engineOutages = new EngineOutages({ log: () => {} });
    const { engineFailed } = extract(['engineAnsweredSince', 'engineFailed'], {
      engineOutages, engineFor,
      modelGrowthAt: new Map([['b', answeredAt]]),
      limitRosterAgents: () => ({ live: [{ id: 'b', current: { provider: 'codex', model: 'gpt-6.2-sol' } }], dormant: [] }),
      stallLadder: { clear: () => {} },
      agentRestarter: { restart: () => Promise.resolve() },
      hive: { registry: () => ({ godId: 'god' }) },
      console
    });
    new Function('engineFailed', 'currentEngineOf', compiled + '\nreturn restart;')(engineFailed, () => 'codex')('a', 'no SessionStart', spawnedAt);
    assert.equal(engineOutages.blocks('a', 'codex', Date.now() + MIN), blocked);
  }
});

test('the first-turn window waits for SessionStart and runs from it', () => {
  const { FirstTurnWatch, FIRST_TURN_MS } = outage();
  const w = new FirstTurnWatch();
  const f = (nowMs, readyAtMs) => ({ sessionAtMs: T0, readyAtMs, activityAt: 0, nowMs, isBoss: false, pending: true, quotaBlocked: false });
  assert.equal(w.check('a', f(T0 + FIRST_TURN_MS + MIN, T0 + 8 * MIN)), null);
  assert.equal(w.check('a', f(T0 + 8 * MIN + FIRST_TURN_MS, T0 + 8 * MIN)), 'failed');
  const starting = firstTurnHarness({ usage: codexSample(T0 + 1000, 0), starting: true });
  starting.beat(T0 + 30 * MIN);
  assert.equal(starting.restarts.length, 0, 'still starting: the stall watch owns it');
});
