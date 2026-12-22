'use strict';

// A WWR candidate that changes nothing Unity reads is gated on the Core lane only: no Unity compile, no EditMode.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { runGtMergeSuite, clearGtBaselineRuns, touchesUnity, gtLanesFor } = loadTs('src/main/gtMergeSuite.ts');

const fail = (lane, name) => ({ key: JSON.stringify([lane, name]), label: `${lane}: ${name}`, comparable: true, mustPass: false });
const lane = (tests, failures = []) => ({ tests, failed: failures.length, failures });
const PLAN = { repo: '/wwr', base: 'base', candidate: 'cand' };
const CORE_ONLY = () => ['Core/Combat/Damage.cs', 'Core.Tests/DamageTests.cs'];
const WITH_ASSETS = () => ['Core/Combat/Damage.cs', 'Assets/Plugins/GravityTactics.Core.dll'];

/** A fake snapshot runner that records the lanes each head was asked for and answers as a real snapshot would. */
function runner(coreByHead = {}) {
  const calls = [];
  const runSnapshot = async (repo, head, signal, lanes) => {
    calls.push([head, lanes]);
    const core = coreByHead[head] ?? lane(10);
    return { compileErrors: [], core, editMode: lanes === 'core' ? null : lane(20) };
  };
  return { calls, runSnapshot };
}

test.beforeEach(() => clearGtBaselineRuns());

test('only Assets, Packages and ProjectSettings count as Unity inputs', () => {
  assert.equal(touchesUnity(['Core/Unit.cs', 'Core.Tests/UnitTests.cs', 'Core.Learn/X.cs', 'docs/a.md', 'AGENTS.md']), false);
  assert.equal(touchesUnity(['Core/Unit.cs', 'Assets/Plugins/GravityTactics.Core.dll']), true);
  assert.equal(touchesUnity(['Packages/manifest.json']), true);
  assert.equal(touchesUnity(['ProjectSettings/ProjectSettings.asset']), true);
});

test('a Core-only candidate runs the Core lane only and says Unity was skipped', async () => {
  const r = runner();
  const out = await runGtMergeSuite(PLAN, { runSnapshot: r.runSnapshot, changedPaths: CORE_ONLY });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(r.calls, [['cand', 'core']]);
  assert.match(out.line, /Unity compile and EditMode skipped/);
});

test('a candidate that touches Assets runs all lanes', async () => {
  const r = runner();
  const out = await runGtMergeSuite(PLAN, { runSnapshot: r.runSnapshot, changedPaths: WITH_ASSETS });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(r.calls, [['cand', 'all']]);
  assert.match(out.line, /EditMode 20 tests/);
});

test('when git cannot list the changed paths the gate runs all lanes', async () => {
  const r = runner();
  await runGtMergeSuite(PLAN, { runSnapshot: r.runSnapshot, changedPaths: () => null });
  assert.deepEqual(r.calls, [['cand', 'all']]);
  assert.equal(gtLanesFor(PLAN, () => null), 'all');
});

test('a Core-only regression declines, compared against a Core-only base run', async () => {
  const red = lane(10, [fail('Core', 'Core.Tests.DamageTests.Pierces')]);
  const r = runner({ cand: red });
  const out = await runGtMergeSuite(PLAN, { runSnapshot: r.runSnapshot, changedPaths: CORE_ONLY });
  assert.equal(out.ok, false);
  assert.deepEqual(out.failing, ['Core: Core.Tests.DamageTests.Pierces']);
  assert.match(out.reason, /Core fast only/);
  assert.deepEqual(r.calls, [['cand', 'core'], ['base', 'core']]);
});

test('a Core-only candidate that fails like its base passes', async () => {
  const red = lane(10, [fail('Core', 'Core.Tests.Old.Red')]);
  const r = runner({ cand: red, base: red });
  const out = await runGtMergeSuite(PLAN, { runSnapshot: r.runSnapshot, changedPaths: CORE_ONLY });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.match(out.line, /also failing on target/);
});

test('a Core-only candidate reuses a full base run, but a full candidate does not reuse a Core-only one', async () => {
  const red = lane(10, [fail('Core', 'Core.Tests.Old.Red')]);
  const r = runner({ full: red, coreOnly: red, full2: red, base: red });
  await runGtMergeSuite({ ...PLAN, candidate: 'full' }, { runSnapshot: r.runSnapshot, changedPaths: WITH_ASSETS });
  await runGtMergeSuite({ ...PLAN, candidate: 'coreOnly' }, { runSnapshot: r.runSnapshot, changedPaths: CORE_ONLY });
  assert.deepEqual(r.calls.filter(([h]) => h === 'base'), [['base', 'all']]);
  clearGtBaselineRuns();
  await runGtMergeSuite({ ...PLAN, candidate: 'coreOnly' }, { runSnapshot: r.runSnapshot, changedPaths: CORE_ONLY });
  await runGtMergeSuite({ ...PLAN, candidate: 'full2' }, { runSnapshot: r.runSnapshot, changedPaths: WITH_ASSETS });
  assert.deepEqual(r.calls.filter(([h]) => h === 'base').slice(1), [['base', 'core'], ['base', 'all']]);
});
