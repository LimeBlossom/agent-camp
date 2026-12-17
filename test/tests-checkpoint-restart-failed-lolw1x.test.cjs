'use strict';

/** Card lolw1x: a queued checkpoint restart that later times out left the checkpoint settled as 'restart' with no implement session. */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createTestsCheckpoint, RESTART_FAILED_CONTINUE } = loadTs('src/main/testsCheckpoint.ts');
const READY = { branch: 'tepig/fix', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement' };

function rig() {
  const s = { settled: [], told: [], ledger: [], cardState: { id: 'c1', assignee: 'tepig' } };
  const cp = createTestsCheckpoint({
    agent: () => ({ id: 'tepig', name: 'Tepig', isGod: false, role: 'Senior Software Developer', current: { provider: 'claude', model: 'm' }, walk: [], live: true }),
    card: () => s.cardState,
    writeHandoff: async () => {},
    settle: (cardId, note, outcome) => { s.settled.push({ cardId, note, outcome }); s.cardState = { ...s.cardState, testsCheckpoint: { state: 'done', outcome: outcome ?? 'restart' } }; },
    holdMail: () => {},
    releaseMail: () => {},
    switcher: { freshRestart: async () => ({ ok: true, state: 'pending' }) },
    tell: (id, cardId, body) => { s.told.push({ id, cardId, body }); },
    ledger: (ev) => s.ledger.push(ev),
    turnsHeld: () => false
  });
  return { s, cp };
}

test('queued restart that times out re-settles as no-restart and tells the worker', async () => {
  const { s, cp } = rig();
  assert.equal((await cp.onSignal('tepig', 'c1', READY)).fired, true);
  assert.equal(s.settled[0].outcome, 'restart');
  assert.equal(cp.restartFailed('tepig'), true);
  assert.equal(s.settled.length, 2);
  assert.equal(s.settled[1].outcome, 'no-restart');
  assert.deepEqual(s.told, [{ id: 'tepig', cardId: 'c1', body: RESTART_FAILED_CONTINUE }]);
  assert.ok(s.ledger.some((e) => e.phase === 'restart-failed'));
  assert.equal(cp.restartFailed('tepig'), false, 'recovers once');
});

test('no checkpoint restart in flight: nothing happens', () => {
  const { s, cp } = rig();
  assert.equal(cp.restartFailed('tepig'), false);
  assert.equal(s.settled.length, 0);
});

test('a card no longer settled as restart is left alone', async () => {
  const { s, cp } = rig();
  await cp.onSignal('tepig', 'c1', READY);
  s.cardState = { ...s.cardState, testsCheckpoint: { state: 'done', outcome: 'no-restart' } };
  assert.equal(cp.restartFailed('tepig'), false);
  assert.equal(s.settled.length, 1);
});

test('a pending restart that applied is not recovered by a later timeout', async () => {
  const { s, cp } = rig();
  await cp.onSignal('tepig', 'c1', READY);
  cp.restartSettled('tepig'); // the switcher applied the queued restart
  assert.equal(cp.restartFailed('tepig'), false);
  assert.equal(s.settled.length, 1);
  assert.deepEqual(s.told, []);
});

// Drive the real mainEngine functions (extracted from source) with a real testsCheckpoint bound.
const ts = require('typescript');
const { indexSource } = require('../test-support/main-source.cjs');
const { SwitchHoldClock, STALE_SWITCH_MS, HOLD_LABELS } = loadTs('src/main/quotaWatch.ts');

function wiringRig() {
  const { s, cp } = rig();
  const ast = ts.createSourceFile('index.ts', indexSource(), ts.ScriptTarget.Latest, true);
  const names = ['switchingHeld', 'holdCheckpointRestart', 'clearCheckpointRestart', 'expireSwitchHold'];
  const body = names.map((n) => ast.statements.find((x) => ts.isFunctionDeclaration(x) && x.name?.text === n).getText(ast)).join('\n');
  const compiled = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const dropped = [];
  let now = 1000;
  const bindings = {
    pendingSwitches: new Map(), checkpointRestarts: new Map(), switchHoldClock: new SwitchHoldClock(), HOLD_LABELS,
    failedLimitSwitchPtys: new Set(), ptyForAgent: (id) => id, Date: { now: () => now },
    hive: { enabled: () => true, appendLog: () => {} }, console: { error: () => {} },
    modelSwitcher: { failed: () => {} }, checkpointMail: { drop: (id) => dropped.push(id) },
    closingTime: { isActive: () => false }, limitWaits: new Map(), testsCheckpoint: cp
  };
  const fns = new Function(...Object.keys(bindings), compiled + '\nreturn { holdCheckpointRestart, clearCheckpointRestart, expireSwitchHold };')(...Object.values(bindings));
  return { s, cp, dropped, ...fns, stale: () => { now += STALE_SWITCH_MS + 1; return now; } };
}

test('wiring: a checkpoint restart hold that times out recovers the card and drops the mail hold', async () => {
  const w = wiringRig();
  await w.cp.onSignal('tepig', 'c1', READY);
  w.holdCheckpointRestart('tepig');
  assert.equal(w.expireSwitchHold('tepig', w.stale()), true);
  assert.equal(w.s.settled[1].outcome, 'no-restart');
  assert.deepEqual(w.s.told.map((t) => t.body), [RESTART_FAILED_CONTINUE]);
  assert.deepEqual(w.dropped, ['tepig']);
});

test('wiring: a restart that applied (hold cleared) is not recovered by a later step-restart timeout', async () => {
  const w = wiringRig();
  await w.cp.onSignal('tepig', 'c1', READY);
  w.holdCheckpointRestart('tepig');
  w.clearCheckpointRestart('tepig'); // applied
  w.holdCheckpointRestart('tepig'); // a later step-boundary restart stalls
  assert.equal(w.expireSwitchHold('tepig', w.stale()), true);
  assert.equal(w.s.settled.length, 1, 'old card not re-settled');
  assert.deepEqual(w.s.told, []);
});
