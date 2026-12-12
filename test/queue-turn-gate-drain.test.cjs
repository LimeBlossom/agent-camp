'use strict';

// Runs useHive's real queue effect (dispatchHead and flush) with a real
// createDrainTurnGate, so a broken hold/release wiring in useHive fails here.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { createDrainTurnGate } = loadTs('src/shared/queueTurnGate.ts');
const hiveNudge = loadTs('src/shared/hiveNudge.ts');
const { inferAgentProvider } = loadTs('src/shared/agentProvider.ts');
const delivery = loadTs('src/renderer/src/hooks/queueDelivery.ts');

const file = 'src/renderer/src/hooks/useHive.ts';
const renderer = ts.createSourceFile(file, fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), ts.ScriptTarget.Latest, true);
const hook = renderer.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'useHive');
const queueEffect = hook.body.statements.find((node) => node.getText(renderer).includes('const dispatchHead ='));
const effectCode = ts.transpileModule(queueEffect.getText(renderer), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const COOLDOWN_MS = 10_000;
const WORK_PROMPT = 'NEXT CARD: task-1 do the thing';
const HUMAN = 'a message Lime typed while the nudge was queued';

function drainHarness() {
  let now = 1_000_000;
  let flush;
  const agent = { id: 'w', ptyId: 'pty-w', status: 'idle', provider: 'claude', isGod: false };
  const holds = [];
  const typed = [];
  const state = {
    agents: [agent],
    messageQueues: { w: [{ id: 'm1', text: WORK_PROMPT }, { id: 'm2', text: HUMAN }] },
    setQueueHold: (id, hold) => holds.push([id, hold]),
    removeQueuedMessage: (src, id) => { state.messageQueues[src] = state.messageQueues[src].filter((m) => m.id !== id); },
    updateAgent() {}
  };
  const api = {
    config: { onboardingComplete: true },
    useEffect: (effect) => { effect(); },
    useStore: { getState: () => state, subscribe: () => () => {} },
    window: { cth: {
      onBossCodexCompactDue: () => () => {},
      controlSnapshot: async () => ({ autoDeliveryPaused: false }),
      hiveInbox: async () => [],
      hiveWakeMode: async () => 'normal',
      hiveModelCheck: async () => ({ closed: false }),
      hiveCanCompact: async () => true,
      hiveQueueCleared: async () => {}
    } },
    Date: { now: () => now },
    console: { log() {}, warn() {}, error() {} },
    ...delivery, inferAgentProvider, ...hiveNudge,
    allowCompactionDelivery: async () => true,
    submitToPty: async (ptyId, text) => { typed.push(text); return true; },
    ptyQuietMs: () => 0,
    QUIESCE_IDLE_MS: 1000,
    deliveryHeldByLimit: () => false,
    terminalAutomationBlockFor: () => null,
    lastFlush: { current: {} }, bootGraceUntil: { current: {} }, limitWaits: { current: {} },
    nudged: { current: {} }, lastCompactUsed: { current: {} },
    turnGate: { current: createDrainTurnGate((x) => hiveNudge.isInboxNudge(x) || hiveNudge.isWorkStartPrompt(x)) },
    setInterval: (fn) => { flush = fn; return 1; },
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {}
  };
  new Function(...Object.keys(api), effectCode)(...Object.values(api));
  const tick = async (ms = COOLDOWN_MS) => {
    now += ms;
    flush();
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  };
  return { agent, holds, typed, state, tick };
}

test('useHive drain: a delivered work prompt holds the human message as turn until the agent works', async () => {
  const h = drainHarness();
  await h.tick();
  assert.deepEqual(h.typed, [WORK_PROMPT]);
  await h.tick();
  assert.deepEqual(h.typed, [WORK_PROMPT], 'the human message waits behind the turn');
  assert.deepEqual(h.holds.at(-1), ['w', 'turn']);
  h.agent.status = 'working';
  await h.tick();
  h.agent.status = 'idle';
  await h.tick();
  assert.deepEqual(h.typed, [WORK_PROMPT, HUMAN], 'a working sample releases the hold');
  assert.deepEqual(h.state.messageQueues.w, []);
});
