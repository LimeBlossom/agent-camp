'use strict';

// Lever 4: a red batch bisects on its failing test files only, then one full gate confirms the accepted set.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { bisectGtBatchNarrowed } = loadTs('src/main/gtMergeSuite.ts');
const { runCampMergeSuite, clearBaselineRuns } = loadTs('src/main/campMergeSuite.ts');

// Each item may break one test file; fullOnly breaks show up only when the whole suite runs.
function fakeGate(calls) {
  return async (group, files) => {
    calls.push({ names: group.map((i) => i.name), files });
    const red = group.filter((i) => i.breaks && (files === null ? true : !i.fullOnly && files.includes(i.breaks)));
    if (!red.length) return { ok: true, line: 'green' };
    return { ok: false, reason: 'red', failing: red.map((i) => i.breaks + ': t'), files: red.map((i) => i.breaks) };
  };
}
const items = (spec) => spec.map(([name, breaks, fullOnly]) => ({ name, breaks, fullOnly }));
const names = (list) => list.map((i) => i.name);

test('a green batch runs one full gate and narrows nothing', async () => {
  const calls = [];
  const out = await bisectGtBatchNarrowed(items([['a'], ['b'], ['c']]), fakeGate(calls));
  assert.deepEqual(names(out.accepted), ['a', 'b', 'c']);
  assert.equal(out.narrowed, null);
  assert.deepEqual(calls.map((c) => c.files), [null]);
});

test('after a red batch the splits run only the failing files, then one full gate confirms the rest', async () => {
  const calls = [];
  const out = await bisectGtBatchNarrowed(items([['a'], ['b'], ['c', 'f.test.cjs'], ['d']]), fakeGate(calls));
  assert.deepEqual(names(out.accepted), ['a', 'b', 'd']);
  assert.deepEqual(out.declined.map((d) => d.item.name), ['c']);
  assert.deepEqual(out.narrowed, ['f.test.cjs']);
  const full = calls.filter((c) => c.files === null);
  assert.deepEqual(full.map((c) => c.names), [['a', 'b', 'c', 'd'], ['a', 'b', 'd']]);
  assert.ok(calls.slice(1, -1).every((c) => c.files && c.files.join() === 'f.test.cjs'));
});

test('a confirm red in a new file widens the set and declines the item behind it', async () => {
  const calls = [];
  const out = await bisectGtBatchNarrowed(items([['a', 'g.test.cjs'], ['b'], ['c', 'f.test.cjs'], ['d']]), fakeGate(calls));
  assert.deepEqual(names(out.accepted), ['b', 'd']);
  assert.deepEqual(out.declined.map((d) => d.item.name).sort(), ['a', 'c']);
  assert.ok(calls.some((c) => c.files && c.files.join() === 'f.test.cjs,g.test.cjs'));
  assert.equal(calls[calls.length - 1].files, null);
});

test('a confirm red in no new file falls back to full gates for the accepted set', async () => {
  const calls = [];
  // b's file fails only under the whole suite, so the narrowed runs cannot see it.
  const out = await bisectGtBatchNarrowed(items([['a'], ['b', 'f.test.cjs', true], ['c', 'f.test.cjs'], ['d']]), fakeGate(calls));
  assert.deepEqual(names(out.accepted), ['a', 'd']);
  assert.deepEqual(out.declined.map((d) => d.item.name).sort(), ['b', 'c']);
  assert.ok(out.declined.find((d) => d.item.name === 'b'));
  const afterConfirm = calls.slice(calls.findIndex((c, i) => i > 0 && c.files === null) + 1);
  assert.ok(afterConfirm.length && afterConfirm.every((c) => c.files === null));
});

test('a red that names no file bisects on full gates throughout', async () => {
  const calls = [];
  const gate = async (group, files) => {
    calls.push(files);
    return group.some((i) => i.name === 'c') ? { ok: false, reason: 'timeout', failing: [] } : { ok: true, line: 'green' };
  };
  const out = await bisectGtBatchNarrowed(items([['a'], ['b'], ['c'], ['d']]), gate);
  assert.deepEqual(names(out.accepted), ['a', 'b', 'd']);
  assert.equal(out.narrowed, null);
  assert.ok(calls.every((f) => f === null));
});

test('a group that does not merge does not spend the narrowing: the first named red narrows the splits', async () => {
  const calls = [];
  const named = fakeGate(calls);
  // The whole batch has no candidate (two members conflict), so its first answer names no file.
  const gate = async (group, files) => (group.length === 4 ? (calls.push({ names: group.map((i) => i.name), files }), { ok: false, reason: 'does not merge cleanly', failing: [] }) : named(group, files));
  const out = await bisectGtBatchNarrowed(items([['a'], ['b', 'f.test.cjs'], ['c'], ['d']]), gate);
  assert.deepEqual(out.narrowed, ['f.test.cjs']);
  assert.deepEqual(out.declined.map((d) => d.item.name), ['b']);
  assert.deepEqual(names(out.accepted), ['a', 'c', 'd']);
  // After the half that named f.test.cjs, every split runs that file alone until the one full confirm.
  const afterNamed = calls.slice(2);
  assert.ok(afterNamed.slice(0, -1).every((c) => c.files && c.files.join() === 'f.test.cjs'), JSON.stringify(calls));
  assert.equal(afterNamed[afterNamed.length - 1].files, null);
});

test('a budget spent before the confirm leaves the accepted set unjudged', async () => {
  const calls = [];
  const gate = fakeGate(calls);
  const out = await bisectGtBatchNarrowed(items([['a'], ['b', 'f.test.cjs']]), gate, () => calls.length < 3);
  assert.deepEqual(out.accepted, []);
  assert.deepEqual(names(out.unjudged), ['a']);
  assert.deepEqual(out.declined.map((d) => d.item.name), ['b']);
});

test('the suite runner runs only the given files and names the failing files on a red', async () => {
  clearBaselineRuns();
  const seen = [];
  const failure = { key: JSON.stringify(['test/f.test.cjs', ['t']]), label: 'test/f.test.cjs: t', comparable: false, mustPass: false };
  const result = await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, {
    files: ['test/f.test.cjs'],
    runSnapshot: async (repo, head, signal, files) => { seen.push([head, files]); return { tests: 1, failed: 1, failures: [failure] }; }
  });
  assert.deepEqual(seen, [['cand', ['test/f.test.cjs']]]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.files, ['test/f.test.cjs']);
});

test('narrowed splits keep one run for the confirm, so the greens found before the budget ran out still land', async () => {
  const calls = [];
  const gate = fakeGate(calls);
  const out = await bisectGtBatchNarrowed(items([['a'], ['b'], ['c'], ['d'], ['e'], ['f'], ['g'], ['h', 'f.test.cjs']]), gate, (reserve) => calls.length + reserve < 4);
  assert.deepEqual(names(out.accepted), ['a', 'b', 'c', 'd']);
  assert.deepEqual(names(out.unjudged), ['e', 'f', 'g', 'h']);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].files, null, 'the last run is the full confirm');
});

test('once landAt greens are found the bisect stops splitting and confirms them; the rest wait unjudged', async () => {
  const calls = [];
  const spec = 'abcdefghijklmno'.split('').map((n) => [n]).concat([['p', 'f.test.cjs']]);
  const out = await bisectGtBatchNarrowed(items(spec), fakeGate(calls), () => true, 8);
  assert.deepEqual(names(out.accepted), 'abcdefgh'.split(''));
  assert.deepEqual(names(out.unjudged), 'ijklmnop'.split(''));
  assert.deepEqual(out.declined, []);
  assert.deepEqual(calls.map((c) => [c.names.length, c.files]), [[16, null], [8, ['f.test.cjs']], [8, null]]);
});

test('startFiles narrows the first run, so a red a past batch already found is not paid for on a full suite', async () => {
  const calls = [];
  const out = await bisectGtBatchNarrowed(items([['a'], ['b'], ['c', 'f.test.cjs'], ['d']]), fakeGate(calls), () => true, Infinity, ['f.test.cjs']);
  assert.deepEqual(names(out.accepted), ['a', 'b', 'd']);
  assert.deepEqual(out.declined.map((d) => d.item.name), ['c']);
  assert.deepEqual(calls[0].files, ['f.test.cjs'], 'the first run is narrowed');
  assert.equal(calls.filter((c) => c.files === null).length, 1, 'only the confirm runs the full suite');
});
