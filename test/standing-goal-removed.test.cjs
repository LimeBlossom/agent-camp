'use strict';

// Lime 12-01 (snip-20261130-145508, option A) + Boss: Standing Goal goes
// everywhere. Add Agent no longer offers or writes a goal, a hire manifest's
// goal is ignored, and the hook / PTY goal injection is gone. Old roster rows
// and old manifests that still carry `goal` must load without error.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('a hire manifest that still carries goal validates and drops it', () => {
  const { validateHireManifest, HIRE_SPEC_V1 } = loadTs('src/shared/hire.ts');
  const res = validateHireManifest({ spec: HIRE_SPEC_V1, name: 'Vault Keeper', description: 'keeps the vault', goal: 'Keep the vault up to date.' });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.ok(!('goal' in res.manifest), 'manifest still carries goal');
  assert.ok(!read('src/shared/hire.ts').includes('goal?: string'), 'HireManifest still declares goal');
});

test('Add Agent offers no goal: no field, no template goals, no goal in the AI draft prompt or the hire', () => {
  const src = read('src/renderer/src/components/AddAgentModal.tsx');
  assert.ok(!src.includes('setGoal'), 'goal state still edited');
  assert.ok(!src.includes("addAgent.goal"), 'Goal row still rendered');
  assert.ok(!/^\s*goal:/m.test(src), 'a template, the draft or the hire still writes goal');
  assert.ok(!/"goal"/.test(src), 'the AI draft prompt still asks for a goal');
});

test('a roster row that still carries a goal folds it into the description on read', () => {
  const os = require('node:os');
  const { RosterStore } = loadTs('src/main/roster.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-fold-'));
  try {
    const row = (id, extra) => ({ id, name: id, character: 'x', accent: 'mint', command: 'claude', cwd: home, ...extra });
    fs.writeFileSync(path.join(home, 'roster.json'), JSON.stringify({
      version: 1, agents: [row('a1', { description: 'Vault Keeper', goal: 'Keep the vault up to date as agents complete tasks.' })],
      archived: [], restorable: [row('r1', { description: 'Vault Keeper', goal: '  Keep the vault up to date as agents complete tasks. ' }), row('r2', { description: 'plain', goal: '' })]
    }));
    const snap = new RosterStore(() => home).read();
    assert.ok(snap, 'roster with goal rows still loads');
    for (const e of [snap.agents[0], snap.restorable[0]]) {
      assert.equal(e.description, 'Vault Keeper: Keep the vault up to date as agents complete tasks.');
      assert.ok(!('goal' in e), 'goal still on the row');
    }
    assert.equal(snap.restorable[1].description, 'plain');
    assert.ok(!('goal' in snap.restorable[1]));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('goal injection plumbing is deleted', () => {
  assert.ok(!read('src/main/hooks.ts').includes('getStandingGoal'), 'hooks.ts still injects a goal');
  assert.ok(!read('src/main/hooks.ts').includes('<goal>'), 'hooks.ts still builds a <goal> block');
  assert.ok(!indexSource().includes('standingGoalFromRoster'), 'index.ts still reads goal from the roster');
  assert.ok(!read('src/renderer/src/hooks/useHive.ts').includes('withStandingGoal'), 'useHive still prepends a goal');
  assert.ok(!read('src/renderer/src/store/store.ts').match(/^\s*goal\?: string;/m), 'Agent still declares goal');
});

test('a folded goal is capped at the description limit', () => {
  const { foldStandingGoal } = loadTs('src/main/roster.ts');
  const out = foldStandingGoal({ description: 'Vault Keeper', goal: 'x'.repeat(500) });
  assert.ok(out.description.length <= 200, `description ${out.description.length} chars`);
  assert.ok(out.description.startsWith('Vault Keeper: xxx'));
  assert.ok(out.description.endsWith('…'));
  assert.equal(foldStandingGoal({ description: 'a', goal: 'short' }).description, 'a: short');
  assert.ok(foldStandingGoal({ goal: 'y'.repeat(300) }).description.length <= 200);
});

test('after a roster write the goal key is gone from roster.json and a second read folds nothing more', () => {
  const os = require('node:os');
  const { RosterStore } = loadTs('src/main/roster.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-fold-write-'));
  try {
    const row = { id: 'a1', name: 'a1', character: 'x', accent: 'mint', command: 'claude', cwd: home, description: 'Vault Keeper', goal: 'Keep the vault current.' };
    fs.writeFileSync(path.join(home, 'roster.json'), JSON.stringify({ version: 1, agents: [row], archived: [], restorable: [] }));
    const store = new RosterStore(() => home);
    const first = store.read();
    assert.equal(store.write(first).ok, true);
    const onDisk = JSON.parse(fs.readFileSync(path.join(home, 'roster.json'), 'utf8'));
    assert.ok(!('goal' in onDisk.agents[0]), 'goal key persisted');
    assert.equal(onDisk.agents[0].description, 'Vault Keeper: Keep the vault current.');
    const second = new RosterStore(() => home).read();
    assert.equal(second.agents[0].description, 'Vault Keeper: Keep the vault current.');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a hire manifest goal folds into the description with the same cap as the roster fold', () => {
  const { validateHireManifest, HIRE_SPEC_V1 } = loadTs('src/shared/hire.ts');
  const ok = validateHireManifest({ spec: HIRE_SPEC_V1, name: 'VK', description: 'keeps the vault', goal: ' Keep it current. ' });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.manifest.description, 'keeps the vault: Keep it current.');
  assert.ok(!('goal' in ok.manifest));
  const only = validateHireManifest({ spec: HIRE_SPEC_V1, name: 'VK', goal: 'Just a goal' });
  assert.equal(only.manifest.description, 'Just a goal');
  const long = validateHireManifest({ spec: HIRE_SPEC_V1, name: 'VK', description: 'd'.repeat(150), goal: 'g'.repeat(300) });
  assert.equal(long.ok, true, JSON.stringify(long.errors));
  assert.ok(long.manifest.description.length <= 200);
  assert.ok(long.manifest.description.endsWith('…'));
  const blank = validateHireManifest({ spec: HIRE_SPEC_V1, name: 'VK', description: 'x', goal: '  ' });
  assert.equal(blank.manifest.description, 'x');
});
