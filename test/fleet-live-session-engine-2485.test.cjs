'use strict';

/** Card task-20261208231718-2485: fleet.json and the Boss floor/who lines showed an agent's roster default
 *  (Grookey: antigravity/gemini-4-neon-medium; Tepig: claude/claude-haiku-5-5) while log.jsonl model-pick +
 *  inference-confirmed showed the live PTY session on claude-opus-5-5 and claude-sonnet-5-5. The fleet row now
 *  reports the live session's entry (spawned entry, refined by the inference-confirmed model) and keeps the
 *  roster default under defaultEngine/defaultModel. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { fleetSessionEntry, fleetLiveEntry, fleetEngineFields, sdkWakeEntry } = loadTs('src/main/fleetEngine.ts');
const { whoLookup } = loadTs('src/main/campTools.ts');

const GROOKEY_DEFAULT = { provider: 'antigravity', model: 'gemini-4-neon-medium' };
const TEPIG_DEFAULT = { provider: 'claude', model: 'claude-haiku-5-5' };

test('a model-pick onto another engine plus inference-confirmed: the row reports the live session', () => {
  const session = fleetSessionEntry(GROOKEY_DEFAULT, { spawned: { provider: 'claude', model: 'claude-opus-5-5' }, confirmedModel: 'claude-opus-5-5' });
  const live = fleetLiveEntry(undefined, GROOKEY_DEFAULT, false, session);
  assert.deepEqual(fleetEngineFields(live.entry, GROOKEY_DEFAULT), {
    engine: 'claude', model: 'claude-opus-5-5', defaultEngine: 'agy', defaultModel: 'gemini-4-neon-medium'
  });
});

test('the inference-confirmed model wins over a spawn that named no model', () => {
  const session = fleetSessionEntry(TEPIG_DEFAULT, { spawned: { provider: 'claude' }, confirmedModel: 'claude-sonnet-5-5' });
  const live = fleetLiveEntry(undefined, TEPIG_DEFAULT, false, session);
  assert.deepEqual(fleetEngineFields(live.entry, TEPIG_DEFAULT), {
    engine: 'claude', model: 'claude-sonnet-5-5', defaultEngine: 'claude', defaultModel: 'claude-haiku-5-5'
  });
});

test('a live session not yet confirmed reports the entry it was spawned on', () => {
  const spawned = { provider: 'antigravity', model: 'gemini-4-neon-medium' };
  assert.deepEqual(fleetSessionEntry(TEPIG_DEFAULT, { spawned }), spawned);
});

test('no live session: no session entry, and the row keeps the roster entry', () => {
  assert.equal(fleetSessionEntry(TEPIG_DEFAULT, undefined), undefined);
  const live = fleetLiveEntry(undefined, TEPIG_DEFAULT, false, undefined);
  assert.deepEqual(live, { entry: TEPIG_DEFAULT, onWake: false });
  assert.deepEqual(fleetEngineFields(live.entry, TEPIG_DEFAULT), {
    engine: 'claude', model: 'claude-haiku-5-5', defaultEngine: 'claude', defaultModel: 'claude-haiku-5-5'
  });
});

test('a running headless wake still wins; a live PTY session wins over an ended wake', () => {
  const wake = { entry: sdkWakeEntry('claude-sonnet-5-5'), rosterAtStart: GROOKEY_DEFAULT };
  const session = { provider: 'claude', model: 'claude-opus-5-5' };
  assert.deepEqual(fleetLiveEntry(wake, GROOKEY_DEFAULT, true, session), { entry: wake.entry, onWake: true });
  assert.deepEqual(fleetLiveEntry(wake, GROOKEY_DEFAULT, false, session), { entry: session, onWake: false });
  assert.deepEqual(fleetLiveEntry(wake, GROOKEY_DEFAULT, false, undefined), { entry: wake.entry, onWake: true });
});

test('writeFleetSnapshot wires the live session into the row and the confirmed model is recorded', () => {
  const src = indexSource();
  const start = src.indexOf('function writeFleetSnapshot(');
  assert.ok(start >= 0);
  const body = src.slice(start, src.indexOf('\n}\n', start));
  assert.match(body, /fleetSessionEntry\(/, 'the row reads the live session entry');
  assert.match(body, /fleetLiveEntry\([^)]*,[^)]*,[^)]*,[^)]+\)/, 'fleetLiveEntry gets the session entry');
  assert.match(body, /fleetEngineFields\(/, 'engine/model and defaultEngine/defaultModel come from fleetEngineFields');
  assert.doesNotMatch(body, /engine: engine \?\? null,\s*model: live\.entry\.model \?\? null/, 'the old roster-only fields are gone');
  const inference = src.slice(src.indexOf('const inference = confirmedClaudeInference(sample);'));
  assert.match(inference.slice(0, 1500), /confirmedModels\.set\(/, 'the inference-confirmed model is kept per agent');
});

test('who reads the fleet engine before the registry provider', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-who-2485-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ agents: { 'grookey-1': { name: 'Grookey', provider: 'antigravity', status: 'working' } } }));
  fs.writeFileSync(path.join(root, 'fleet.json'), JSON.stringify({ agents: [
    { id: 'grookey-1', name: 'Grookey', engine: 'claude', model: 'claude-opus-5-5', defaultEngine: 'agy', defaultModel: 'gemini-4-neon-medium' }
  ] }));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [] }));
  assert.equal(whoLookup({ hiveRoot: root, agent: 'grookey' }).line, 'Grookey [grookey-1] | claude | claude-opus-5-5 | working');
});
