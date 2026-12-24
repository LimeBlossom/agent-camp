'use strict';

// When the current step changes to a different kind, the agent's next session re-picks its
// engine, so a Codex session never carries on into a code step and a Claude tests session
// never carries on into an art step. Before this, the tests checkpoint pinned the current
// engine for its own fresh start whatever the next step was.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { hiveSource, indexSource } = require('../test-support/main-source.cjs');

const { createModelSwitcher } = loadTs('src/main/modelSwitch.ts');
const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');
const steps = () => loadTs('src/shared/cardSteps.ts');
const boundary = () => loadTs('src/main/stepBoundary.ts');

const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const ASTRA = { provider: 'codex', model: 'gpt-6.2-astra' };
const READY = { branch: 'charmander/red', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement' };
const THREE = [{ title: 'tests', kind: 'code' }, { title: 'art', kind: 'splat' }, { title: 'wire', kind: 'code' }];
const AGENT = { id: 'charmander', name: 'Charmander', isGod: false, role: 'Senior Software Developer', current: OPUS, walk: [OPUS, ASTRA], live: true };

function switcher() {
  return createModelSwitcher({
    now: () => 0,
    agent: (id) => ({ id, name: id, isGod: false, current: OPUS, walk: [OPUS, ASTRA], live: false }),
    quiet: () => true,
    closing: () => false,
    choices: () => [OPUS, ASTRA],
    persistPin: () => {},
    persistEngine: () => {},
    restart: async () => true,
    ledger: () => {},
    storedPin: () => null
  });
}

test('a fresh restart that re-picks holds no engine for its fresh start', async () => {
  const sw = switcher();
  await sw.freshRestart('w', 'step', { repick: true });
  assert.equal(sw.pinned('w', () => true), null);
  const held = switcher();
  await held.freshRestart('w', 'checkpoint');
  assert.deepEqual(held.pinned('w', () => true), { entry: OPUS, source: 'fresh-restart' }, 'a plain fresh restart still holds its engine');
});

function checkpoint(card) {
  const fresh = [];
  const cp = createTestsCheckpoint({
    turnsHeld: () => false,
    agent: () => AGENT,
    card: () => card,
    writeHandoff: async () => {},
    settle: () => {},
    holdMail: () => {},
    releaseMail: () => {},
    switcher: { freshRestart: async (id, reason, opts) => { fresh.push({ id, reason, opts }); return { ok: true, state: 'switching' }; } },
    ledger: () => {}
  });
  return { cp, fresh };
}

test("the tests checkpoint on an art card re-picks for the art step", async () => {
  const { cp, fresh } = checkpoint({ id: 'px', assignee: 'charmander', kind: 'splat', tests: true });
  assert.equal((await cp.onSignal('charmander', 'px', READY)).fired, true);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].opts?.repick, true);
});

test('the tests checkpoint on a code card, or one with no kind, keeps the engine as before', async () => {
  for (const extra of [{ kind: 'code' }, {}]) {
    const { cp, fresh } = checkpoint({ id: 'c1', assignee: 'charmander', ...extra });
    await cp.onSignal('charmander', 'c1', READY);
    assert.equal(fresh.length, 1);
    assert.notEqual(fresh[0].opts?.repick, true, JSON.stringify(extra));
  }
});

test('stepChange names the step a patch finished and the one now current', () => {
  const { stepChange } = steps();
  const before = { kind: 'splat', steps: THREE, testsReady: READY };
  const ch = stepChange(before, { ...before, stepsDone: [{ step: 2 }] });
  assert.equal(ch.from.number, 2);
  assert.equal(ch.from.kind, 'splat');
  assert.equal(ch.to.number, 3);
  assert.equal(ch.to.kind, 'code');
  assert.equal(stepChange(before, { ...before, notes: 'x' }), null);
});

function rig(agent = AGENT, needsHardRepick, baseEffort) {
  const s = { handoffs: [], fresh: [], ledger: [], told: [] };
  const b = boundary().createStepBoundary({
    agent: () => agent,
    needsHardRepick,
    baseEffort,
    writeHandoff: async (id, ctx) => { s.handoffs.push({ id, ctx }); },
    announce: (id, cardId, text) => { s.told.push({ id, cardId, text }); },
    switcher: { freshRestart: async (id, reason, opts) => { s.fresh.push({ id, reason, opts }); return { ok: true, state: 'switching' }; } },
    ledger: (row) => s.ledger.push(row)
  });
  return { s, b };
}
const ART = { number: 2, total: 3, title: 'art', kind: 'splat', tests: false };
const WIRE = { number: 3, total: 3, title: 'wire', kind: 'code', tests: false };

test('finishing an art step ends the session and the next one re-picks for the code step', async () => {
  const { s, b } = rig({ ...AGENT, current: ASTRA });
  assert.equal((await b.onStepAdvance('charmander', 'px', ART, WIRE)).restarted, true);
  assert.equal(s.handoffs.length, 1);
  assert.deepEqual(s.fresh.map((f) => [f.id, f.opts?.repick]), [['charmander', true]]);
  assert.match(s.told[0].text, /step 3\/3 wire \(code\)/);
  assert.equal(s.ledger[0].kind, 'step-boundary');
  assert.equal(s.ledger[0].cardId, 'px');
  assert.equal(s.ledger[0].from, 'step 2/3 art (splat)');
  assert.equal(s.ledger[0].to, 'step 3/3 wire (code)');
});

test('a step of the same kind carries on in the same session', async () => {
  const { s, b } = rig();
  const next = { number: 3, total: 3, title: 'more code', kind: 'code', tests: false };
  assert.equal((await b.onStepAdvance('charmander', 'px', { ...ART, kind: 'code' }, next)).restarted, false);
  assert.equal(s.fresh.length, 0);
  assert.equal(s.handoffs.length, 0);
});

test('a same-kind hard step repicks only when the current engine is ineligible', async () => {
  const from = { ...ART, kind: 'code', difficulty: 'easy' };
  const to = { ...WIRE, difficulty: 'hard' };
  for (const ineligible of [true, false]) {
    const { s, b } = rig(AGENT, () => ineligible);
    assert.equal((await b.onStepAdvance('charmander', 'c', from, to)).restarted, ineligible);
    assert.deepEqual(s.fresh.map((f) => f.opts?.repick), ineligible ? [true] : []);
  }
});

test('the Boss and a sleeping agent are never restarted at a step boundary', async () => {
  for (const agent of [{ ...AGENT, isGod: true }, { ...AGENT, live: false }]) {
    const { s, b } = rig(agent);
    assert.equal((await b.onStepAdvance('charmander', 'px', ART, WIRE)).restarted, false);
    assert.equal(s.fresh.length, 0);
  }
});

test('a landed stepDone reaches the step boundary', () => {
  const hive = hiveSource();
  assert.ok(/setStepObserver\(/.test(hive), 'hive.ts takes a step observer');
  assert.ok(/stepChange\(/.test(hive), 'hive.ts finds the step change with stepChange');
  const main = indexSource();
  assert.ok(/hive\.setStepObserver\([^]*?stepBoundary\.onStepAdvance\(/.test(main), 'index.ts wires the observer to stepBoundary.onStepAdvance');
});

test('a step boundary where the effective effort differs restarts; equal effective effort does not', async () => {
  const a = { number: 1, total: 2, title: 'a', kind: 'code', tests: false };
  const b2 = { number: 2, total: 2, title: 'b', kind: 'code', tests: false };
  const run = async (from, to, card = 'high') => { const r = rig(AGENT, undefined, () => card); return [(await r.b.onStepAdvance('charmander', 'px', from, to)).restarted, r.s]; };
  const [up, s] = await run(a, { ...b2, effort: 'max' });
  assert.equal(up, true);
  assert.equal(s.fresh[0].opts.repick, true);
  assert.equal((await run({ ...a, effort: 'low' }, b2))[0], true);
  assert.equal((await run({ ...a, effort: 'high' }, b2))[0], false);
  assert.equal((await run(a, b2))[0], false);
});
