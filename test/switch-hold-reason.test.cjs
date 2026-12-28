'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { holdReason, quotaBlocked, isQuotaHold, SwitchHoldClock, STALE_SWITCH_MS, HOLD_LABELS } = loadTs('src/main/quotaWatch.ts');
const { fleetHoldReason, fleetQuotaBlocked } = loadTs('src/main/fleetEngine.ts');
const { activeLimitHold } = loadTs('src/shared/limitHold.ts');

const none = { has: () => false };
const only = (id) => ({ has: (k) => k === id });
const state = (over) => ({ id: 'a', checkpointRestarts: none, limitWaits: none, pendingSwitches: none, engineLimitHits: none, agyRefused: false, engineExhausted: false, ...over });

test('a pending switch or checkpoint restart is named as such and is not quota-blocked', () => {
  const sw = state({ pendingSwitches: only('a') });
  assert.equal(holdReason(sw), 'model-switch');
  assert.equal(quotaBlocked(sw), false);
  assert.equal(fleetQuotaBlocked(sw, false), false);
  const cp = state({ checkpointRestarts: only('a') });
  assert.equal(holdReason(cp), 'checkpoint-restart');
  assert.equal(quotaBlocked(cp), false);
  assert.match(HOLD_LABELS['checkpoint-restart'], /checkpoint restart pending/);
  assert.match(HOLD_LABELS['model-switch'], /model switch pending/);
});

test('real limits name themselves and stay quota-blocked', () => {
  assert.equal(holdReason(state({ limitWaits: only('a') })), 'limit-wait');
  assert.equal(holdReason(state({ engine: 'x', engineLimitHits: only('x') })), 'engine-limit');
  assert.equal(holdReason(state({ agyRefused: true })), 'agy-refused');
  for (const r of ['limit-wait', 'engine-limit', 'agy-refused']) assert.equal(isQuotaHold(r), true);
  assert.equal(quotaBlocked(state({ limitWaits: only('a') })), true);
  assert.equal(holdReason(state()), null);
});

test('a running wake ignores holds keyed to the PTY session', () => {
  assert.equal(fleetHoldReason(state({ pendingSwitches: only('a') }), true), null);
});

test('a switch held past the bound is stale; a fresh one and a cleared one are not', () => {
  const c = new SwitchHoldClock();
  c.observe('a', true, 1000);
  assert.equal(c.stale('a', 1000 + STALE_SWITCH_MS - 1), false);
  c.observe('a', true, 5000);
  assert.equal(c.stale('a', 1000 + STALE_SWITCH_MS), true);
  c.observe('a', false, 2_000_000);
  assert.equal(c.stale('a', 9_000_000), false);
  c.observe('a', true, 3_000_000);
  assert.equal(c.stale('a', 3_000_001), false);
});

// Run the main-process beat and restart guard without booting Electron.
function switchRecoveryRig() {
  const source = indexSource();
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const functions = ['switchingHeld', 'holdCheckpointRestart', 'clearCheckpointRestart', 'expireSwitchHold', 'runLimitBeat'];
  const bodies = functions.map((name) => ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name).getText(ast));
  const restarter = ast.statements.filter(ts.isVariableStatement).flatMap((node) => [...node.declarationList.declarations])
    .find((node) => node.name.getText(ast) === 'agentRestarter');
  const blocked = restarter.initializer.arguments[0].properties.find((node) => node.name?.getText(ast) === 'blocked').initializer;
  const compiled = ts.transpileModule(`${bodies.join('\n')}\nconst blocked = ${blocked.getText(ast)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const rows = [];
  const failed = [];
  const dropped = [];
  const pendingSwitches = new Map();
  const checkpointRestarts = new Map();
  const switchHoldClock = new SwitchHoldClock();
  const limitWaits = new Map();
  let now = 1000;
  const bindings = {
    pendingSwitches, checkpointRestarts, switchHoldClock, HOLD_LABELS,
    failedLimitSwitchPtys: new Set(), ptyForAgent: (id) => id,
    Date: { now: () => now },
    hive: { enabled: () => true, appendLog: (event) => rows.push(event) },
    console: { error: () => {} },
    modelSwitcher: { failed: (id) => failed.push(id) },
    checkpointMail: { drop: (id) => dropped.push(id) },
    closingTime: { isActive: () => false },
    limitWaits,
    activeLimitHold,
    limitBeatRunning: true,
  };
  const rig = new Function(...Object.keys(bindings), compiled + '\nreturn { runLimitBeat, blocked, holdCheckpointRestart };')(...Object.values(bindings));
  return {
    ...rig, pendingSwitches, checkpointRestarts, limitWaits, rows, failed, dropped,
    elapse: (ms) => { now += ms; },
    propose: (id) => {
      pendingSwitches.set(id, { manual: true, from: 'old', to: 'new' });
      switchHoldClock.observe(id, true, now);
    },
  };
}

test('the limit beat reports and clears expired proposals and checkpoint holds even while a limit read is in progress', async () => {
  const rig = switchRecoveryRig();
  rig.propose('switch');
  rig.holdCheckpointRestart('checkpoint');
  rig.elapse(STALE_SWITCH_MS - 1);
  rig.propose('fresh');
  await rig.runLimitBeat();
  assert.deepEqual(rig.rows, []);
  rig.elapse(1);
  await rig.runLimitBeat();
  await rig.runLimitBeat();
  assert.deepEqual(rig.rows.map(({ kind, agentId, hold }) => [kind, agentId, hold]), [
    ['model-switch-failed', 'switch', 'model-switch'],
    ['model-switch-failed', 'checkpoint', 'checkpoint-restart'],
  ]);
  assert.deepEqual([...rig.pendingSwitches.keys()], ['fresh']);
  assert.equal(rig.checkpointRestarts.size, 0);
  assert.deepEqual(rig.failed, ['switch', 'checkpoint']);
  assert.deepEqual(rig.dropped, rig.failed);
  assert.equal(rig.blocked('switch', false), null);
});

test('restart_agent refuses a limit hold until its reset time, as the stall ladder reads it', () => {
  const rig = switchRecoveryRig();
  rig.limitWaits.set('a', { provider: 'codex', resetAtMs: 5000 });
  rig.limitWaits.set('unknown', { provider: 'codex' });
  assert.match(rig.blocked('a', false), /held at a usage limit, not hung/);
  assert.equal(rig.blocked('a', true), null);
  rig.elapse(4000);
  assert.equal(rig.blocked('a', false), null, 'the reset time passed: the hold no longer explains the silence');
  assert.match(rig.blocked('unknown', false), /held at a usage limit/);
});

test('restart_agent clears a stale switch before the next limit beat and respects a fresh hold', () => {
  const rig = switchRecoveryRig();
  rig.propose('switch');
  assert.match(rig.blocked('switch', false), /already in flight/);
  rig.elapse(STALE_SWITCH_MS);
  assert.equal(rig.blocked('switch', false), null);
  assert.equal(rig.pendingSwitches.has('switch'), false);
  assert.equal(rig.rows.length, 1);
  rig.propose('switch');
  assert.match(rig.blocked('switch', false), /already in flight/);
});
