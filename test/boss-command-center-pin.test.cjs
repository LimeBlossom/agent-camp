'use strict';

// Lime 12-11 (task-20261211211028-4924): the Boss can be pinned to a model from the
// desktop Command Center. Selecting the Boss shows CommandCenterPanel, never
// EditAgentModal, so its Pin row was out of reach; and the Engine row wrote
// godProvider/godModel and restarted, which the next fresh Boss pick walked away from.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { createModelSwitcher } = loadTs('src/main/modelSwitch.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const { pickAgentEntry } = loadTs('src/main/tierPick.ts');

const NOW = Date.parse('2026-12-11T20:00:00Z');
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const ASTRA = { provider: 'codex', model: 'gpt-6.2-astra' };
const TIERS = { top: [ASTRA], strong: [OPUS], medium: [SONNET], light: [] };
const always = () => true;

/** The Boss on the switcher as main wires it: persistPin is what writes config godPin. */
function bossRig(current = SONNET, storedPin = null) {
  const s = { godPin: storedPin, restarts: [] };
  const sw = createModelSwitcher({
    now: () => NOW,
    agent: (id) => (id === 'boss' ? { id: 'boss', name: 'Pikachu', isGod: true, current, walk: [OPUS, SONNET], live: true } : null),
    quiet: () => true,
    closing: () => false,
    choices: () => [OPUS, SONNET, ASTRA],
    persistPin: (id, entry) => { if (id === 'boss') s.godPin = entry; },
    persistEngine: () => {},
    storedPin: () => s.godPin,
    restart: async (id, from, to) => { s.restarts.push({ id, from, to }); return true; },
    ledger: () => {}
  });
  return { s, sw };
}

const freshBossPick = (sw) => pickAgentEntry({
  walk: resolveAgentWalk({ tiers: TIERS, agentTier: 'medium', isGod: true, nowMs: NOW }),
  candidateOf: (e) => ({ engine: e.model, label: `${e.provider}/${e.model}` }),
  readings: {},
  nowMs: NOW,
  pin: sw.pinnedEntry('boss', always)
});

test('pinning the Boss as engine:pinModel does persists godPin and the next fresh pick returns it', async () => {
  const { s, sw } = bossRig();
  const r = await sw.switchAgentModel('boss', OPUS, 'desktop', { confirmBoss: true });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(s.godPin, OPUS, 'godPin is written');
  const p = freshBossPick(sw);
  assert.equal(p.pinned, true, p.reason);
  assert.deepEqual(p.entry, OPUS);
});

test('the pin survives a Camp restart: a new switcher reads godPin back as the stored pin', () => {
  const { sw } = bossRig(SONNET, OPUS);
  const p = freshBossPick(sw);
  assert.equal(p.pinned, true, p.reason);
  assert.deepEqual(p.entry, OPUS);
});

test('pinning the model the Boss already runs still persists godPin', async () => {
  const { s, sw } = bossRig(OPUS);
  const r = await sw.switchAgentModel('boss', OPUS, 'desktop', { confirmBoss: true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.noop, true);
  assert.deepEqual(s.godPin, OPUS, 'a no-op switch must still store the pin, or it is gone after a Camp restart');
});

const CC = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/CommandCenterPanel.tsx'), 'utf8');

function fnBody(src, header) {
  const at = src.indexOf(header);
  assert.ok(at >= 0, `${header} not found`);
  return src.slice(at, src.indexOf('\n  };\n', at));
}

test('the Command Center has a Boss pin control: current godPin, clear, and a pin dropdown', () => {
  const at = CC.indexOf('data-testid="boss-pin"');
  assert.ok(at > 0, 'boss pin control rendered');
  assert.match(CC, /godPin/, 'shows the current godPin');
  assert.match(CC, /tierEntryText\(bossPin\)/, 'pin shown as a tier entry');
  assert.match(CC, /window\.cth\.clearAgentPin\(/, 'clear pin action');
  assert.match(CC, /window\.cth\.pinAgentModel\(/, 'pin action');
  assert.match(CC, /resolveAgentWalk\(\{[^}]*isGod: true/, 'choices come from the Boss walk');
});

test('the Engine row pins: Apply calls pinAgentModel and no longer writes godProvider/godModel and restarts itself', () => {
  const body = fnBody(CC, 'const applyBossEngine = async');
  assert.match(body, /window\.cth\.pinAgentModel\(a\.id/, 'Apply pins the chosen entry');
  assert.ok(!/godProvider/.test(body), 'Apply still writes godProvider directly');
  assert.ok(!/restartWithModel\(/.test(body), 'Apply restarts on its own as well (double restart with the pin switch)');
  assert.match(body, /\.error/, 'a refused pin (e.g. Fable on the Boss) is shown');
});
