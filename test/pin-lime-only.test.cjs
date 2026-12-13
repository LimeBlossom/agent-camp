'use strict';

// Pins are Lime's only (ruling 2026-11-26). Live: restart_agent without a model restarted
// Bulbasaur and Charmander onto the next tier entry, codex/gpt-6.2-sol, and the restart's
// startFresh stored that entry as the persisted roster.json pin, so every later card
// started "pinned to codex/gpt-6.2-sol".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { createModelSwitcher } = loadTs('src/main/modelSwitch.ts');
const { validateRestartRequest } = loadTs('src/main/agentRestart.ts');

const NOW = Date.parse('2026-11-26T19:50:00Z');
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };

function rig() {
  const s = { pins: [], engines: [] };
  const sw = createModelSwitcher({
    now: () => NOW,
    agent: (id) => ({ id, name: id, isGod: false, current: OPUS, walk: [OPUS, SOL], live: false }),
    quiet: () => true,
    closing: () => false,
    choices: () => [OPUS, SOL],
    persistPin: (id, entry) => s.pins.push({ id, entry }),
    persistEngine: (id, entry) => s.engines.push({ id, entry }),
    restart: async () => true,
    ledger: () => {},
    storedPin: () => null
  });
  return { s, sw };
}

test('a restart onto the next tier entry stores the engine, never a pin', () => {
  const { s, sw } = rig();
  sw.restartOn('w', SOL);
  assert.deepEqual(s.pins, []);
  assert.deepEqual(s.engines, [{ id: 'w', entry: SOL }]);
});

test('the restart holds its own fresh start only', () => {
  const { sw } = rig();
  sw.restartOn('w', SOL);
  assert.deepEqual(sw.pinned('w', () => true), { entry: SOL, source: 'fresh-restart' });
  assert.equal(sw.pinned('w', () => true), null, 'the next card walks its tiers');
});

test('a checkpoint restart (keep or timeout) writes no pin', async () => {
  const { s, sw } = rig();
  await sw.freshRestart('w', 'checkpoint');
  assert.deepEqual(s.pins, []);
});

test("Lime's own switch from the phone or desktop is what stores a pin", async () => {
  const { s, sw } = rig();
  await sw.switchAgentModel('w', SOL, 'phone');
  assert.deepEqual(s.pins, [{ id: 'w', entry: SOL }]);
});

test('restart_agent no longer takes a model: the model is Lime\'s choice', () => {
  const roster = { godId: 'god', known: () => true, isGod: (id) => id === 'god' };
  const r = validateRestartRequest('god', { agentId: 'w', reason: 'hung', model: SOL }, roster);
  assert.equal(r.ok, false);
  assert.match(r.error, /model/);
  assert.equal(validateRestartRequest('god', { agentId: 'w', reason: 'hung' }, roster).ok, true);
  const tools = fs.readFileSync(path.join(__dirname, '../src/main/campTools.ts'), 'utf8');
  const restartTool = tools.slice(tools.indexOf("name: 'restart_agent'"), tools.indexOf("name: '", tools.indexOf("name: 'restart_agent'") + 10));
  assert.doesNotMatch(restartTool, /model:\s*\{/, 'the camp tool schema has no model param');
});

test('main wires the pin writer only into the human switch path', () => {
  const src = indexSource();
  assert.equal(/persistModelChoice\(/.test(src), false, 'the combined engine+pin writer is gone');
  const calls = src.match(/persistPin\(/g) ?? [];
  assert.equal(calls.length, 2, 'one definition and the modelSwitch deps wiring');
});
