'use strict';

// Lime 12-01 (snip-20261130-145508, option A): the Edit Agent modal drops the
// engine controls a fresh start overrides (Provider / Model / Effort), the
// Codex Sandbox / Network rows, the embedded camp tier catalog and the
// Standing Goal field. It keeps identity, Model Tier with a compact pin,
// workspace, the Unity / Blender toggles, Description and Keep Running.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/EditAgentModal.tsx'), 'utf8');

function savePatch() {
  const m = SRC.match(/updateAgent\(agent\.id, \{([\s\S]*?)\n {4}\}\);/);
  assert.ok(m, 'save still patches the roster via updateAgent(agent.id, {...})');
  return m[1];
}

test('no Provider, Model or Effort rows and save leaves the engine alone', () => {
  for (const label of ['"Provider"', '"Model"', '"Effort"']) {
    assert.ok(!SRC.includes(`<Row label=${label}`), `row ${label} still rendered`);
  }
  assert.ok(!SRC.includes('AGENT_PROVIDER_PRESETS'), 'provider picker still rendered');
  assert.ok(!SRC.includes('setAgentEffort'), 'save still writes reasoning effort');
  assert.ok(!SRC.includes('buildSpawnCommand'), 'save still rebuilds the spawn command');
  const patch = savePatch();
  for (const key of ['provider', 'model', 'command']) {
    assert.ok(!new RegExp(`^\\s*${key}[,:]`, 'm').test(patch), `save patch still writes ${key}`);
  }
});

test('no Codex Sandbox or Network rows and save does not write them', () => {
  assert.ok(!SRC.includes('<Row label="Sandbox"'));
  assert.ok(!SRC.includes('<Row label="Network"'));
  assert.ok(!SRC.includes('setCodexSandbox'), 'save still writes the Codex sandbox level');
  assert.ok(!/\{\s*network\s*\}/.test(SRC), 'save still sends network to setWorkspace');
});

test('no embedded tier catalog; pin is one compact control', () => {
  assert.ok(!SRC.includes('walk.tiers.map'), 'tier catalog still rendered');
  assert.ok(!SRC.includes('Edit the tier lists'), 'catalog prose still rendered');
  assert.equal(SRC.split('pinAgentModel(').length - 1, 1, 'pinAgentModel should be called from one compact control');
  assert.ok(SRC.includes('clearAgentPin('), 'clear pin kept');
  assert.ok(SRC.includes('data-testid="agent-tier"'), 'Model tier row kept');
  assert.ok(SRC.includes('data-testid="agent-pin"'), 'compact pin control present');
});

test('no Standing Goal field and save keeps any stored goal untouched', () => {
  assert.ok(!SRC.includes('setGoal'), 'goal state still edited');
  assert.ok(!/label="Goal/.test(SRC), 'Goal row still rendered');
  assert.ok(!/^\s*goal[,:]/m.test(savePatch()), 'save patch still writes goal');
});

test('kept fields are still there', () => {
  for (const label of ['"Name"', '"Character"', '"Color"', '"Folder"', '"Extra folders"', '"Unity"', '"Description"', '{t(\'editAgent.blenderMcp\')}', '{t(\'editAgent.keepRunning\')}']) {
    assert.ok(SRC.includes(`<Row label=${label}`), `row ${label} missing`);
  }
});
