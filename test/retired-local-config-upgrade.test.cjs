'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

let userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-retired-local-config-'));
const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: { app: { getPath: () => userData } }
};

const { readConfig, writeConfig } = loadTs('src/main/config.ts');
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-5' };
const LOCAL = { provider: 'claude', model: 'triage-local' };
const CODEX = { provider: 'codex', model: 'gpt-6.2-sol' };

test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

test('startup and auto-wake config reads recover stale Boss selections from configured hosted choices', () => {
  const configPath = path.join(userData, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    snapshotDefaultsCleanedV1: true,
    godModel: LOCAL.model,
    godModels: [LOCAL, OPUS, SONNET],
    godPin: LOCAL,
    defaultCommand: 'claude --model triage-local',
    defaultModel: LOCAL.model,
    modelTiers: { top: [OPUS], strong: [SONNET], medium: [LOCAL], light: [] },
    localOnlyAgents: ['worker-local']
  }));

  const startup = readConfig();
  const autoWake = readConfig();
  for (const cfg of [startup, autoWake]) {
    assert.equal(cfg.godProvider, 'claude');
    assert.equal(cfg.godModel, OPUS.model, 'use the first supported hosted Boss choice already saved');
    assert.equal(cfg.godPin, undefined, 'stale local pin cannot hold the Boss on the retired model');
    assert.equal(cfg.defaultCommand, 'claude', 'stale local model argument is removed from the launch recipe');
    assert.equal(cfg.defaultModel, OPUS.model, 'stale global default recovers to the first configured hosted tier model');
    assert.deepEqual(cfg.modelTiers, { top: [OPUS], strong: [SONNET], medium: [], light: [] });
    assert.deepEqual(cfg.localOnlyAgents, ['worker-local'], 'worker isolation policy is preserved');
  }
});

test('fresh explicit retired Boss selection is not silently rewritten to a hosted model', () => {
  const configPath = path.join(userData, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    snapshotDefaultsCleanedV1: true,
    godProvider: 'claude',
    godModel: LOCAL.model,
    godModels: [],
    defaultCommand: 'claude'
  }));
  const cfg = readConfig();
  assert.equal(cfg.godModel, undefined, 'no saved supported choice means model selection remains explicit');
  assert.equal(cfg.godModelSelectionRequired, true, 'startup must surface that Boss needs a model selection');
  assert.equal(writeConfig({ godModel: OPUS.model }).godModelSelectionRequired, false, 'a supported explicit selection clears the startup refusal');
});

test('stale Boss selection recovers from a compatible hosted Claude choice when godProvider was omitted', () => {
  const configPath = path.join(userData, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    snapshotDefaultsCleanedV1: true,
    godModel: LOCAL.model,
    godModels: [LOCAL, OPUS],
    defaultCommand: 'claude'
  }));
  const cfg = readConfig();
  assert.equal(cfg.godProvider, 'claude');
  assert.equal(cfg.godModel, OPUS.model);
  assert.equal(cfg.godModelSelectionRequired, false);
});

test('stale global model recovers only from a catalog model compatible with defaultCommand provider', () => {
  const configPath = path.join(userData, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    snapshotDefaultsCleanedV1: true,
    defaultCommand: 'codex',
    defaultModel: LOCAL.model,
    modelTiers: { top: [OPUS, CODEX], strong: [], medium: [], light: [] }
  }));
  assert.equal(readConfig().defaultModel, CODEX.model);
});

test('selection-required state recomputes when a compatible saved Boss choice arrives', () => {
  const configPath = path.join(userData, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    snapshotDefaultsCleanedV1: true,
    godProvider: 'claude',
    godModel: LOCAL.model,
    godModels: [CODEX],
    godModelSelectionRequired: false,
    defaultCommand: 'claude'
  }));
  assert.equal(readConfig().godModelSelectionRequired, true, 'incompatible provider and stale false flag cannot suppress refusal');
  writeConfig({ godModels: [CODEX, OPUS] });
  const recovered = readConfig();
  assert.equal(recovered.godModel, OPUS.model);
  assert.equal(recovered.godModelSelectionRequired, false);
});

test('selection-required state clears for an already persisted compatible Boss model', () => {
  const configPath = path.join(userData, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    snapshotDefaultsCleanedV1: true,
    godProvider: 'claude',
    godModel: OPUS.model,
    godModels: [CODEX],
    godModelSelectionRequired: true,
    defaultCommand: 'claude'
  }));
  const cfg = readConfig();
  assert.equal(cfg.godModel, OPUS.model);
  assert.equal(cfg.godModelSelectionRequired, false);
});

test('ordinary unchanged provider writes keep provider defaults and do not require a model selection', () => {
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
    snapshotDefaultsCleanedV1: true,
    godProvider: 'claude',
    defaultCommand: 'claude'
  }));
  const written = writeConfig({ godProvider: 'claude' });
  const reread = readConfig();
  assert.notEqual(written.godModelSelectionRequired, true);
  assert.notEqual(reread.godModelSelectionRequired, true);
  assert.equal(reread.godModel, OPUS.model, 'the existing Claude provider default remains in effect');
});

test('switching Boss provider while model is unset does not create retirement refusal', () => {
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
    snapshotDefaultsCleanedV1: true,
    godProvider: 'claude',
    defaultCommand: 'claude'
  }));
  writeConfig({ godProvider: 'codex', godModel: undefined });
  const reread = readConfig();
  assert.equal(reread.godProvider, 'codex');
  assert.notEqual(reread.godModelSelectionRequired, true);
});

test('an explicit custom Boss model survives subsequent config reads', () => {
  const customModel = 'claude-custom-local-profile';
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
    snapshotDefaultsCleanedV1: true,
    godProvider: 'claude',
    defaultCommand: 'claude'
  }));
  writeConfig({ godModel: customModel });
  const reread = readConfig();
  assert.equal(reread.godModel, customModel);
  assert.notEqual(reread.godModelSelectionRequired, true);
});
