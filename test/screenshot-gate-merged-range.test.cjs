'use strict';

require('../test-support/fixture-identity.cjs');

/** Card 2086: the screenshot gate judges the card's own commits, not everything lime/local gained since main. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { branchChangedFiles } = loadTs('src/main/approvedMerge.ts');

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotgate-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  const commit = (file, msg) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), msg); g('add', '-A'); g('commit', '-qm', msg); return g('rev-parse', 'HEAD'); };
  g('init', '-q', '-b', 'main'); commit('README.md', 'base');
  g('checkout', '-qb', 'lime/local');
  commit('src/renderer/Other.tsx', 'other card renderer change');
  g('checkout', '-qb', 'card/x');
  const head = commit('test/x.test.cjs', 'tests');
  const tip = commit('src/main/x.ts', 'fix');
  g('checkout', '-q', 'lime/local'); g('merge', '-q', '--ff-only', 'card/x');
  return { dir, head, tip };
}

test('a card already merged into lime/local is judged on its own commits (merges[] sha), not the stale main fork', () => {
  const { dir, head, tip } = repo();
  const files = branchChangedFiles(dir, 'card/x', head, [tip]);
  assert.deepEqual(files.sort(), ['src/main/x.ts', 'test/x.test.cjs']);
});

/** Card shotgate (2108): the recorded head was the branch's base, another card's renderer commit already on lime/local. */
function baseHeadRepo(mergeHow) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotgate-base-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  const commit = (file, msg) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), msg); g('add', '-A'); g('commit', '-qm', msg); return g('rev-parse', 'HEAD'); };
  g('init', '-q', '-b', 'main'); commit('README.md', 'base');
  g('checkout', '-qb', 'lime/local');
  const otherCard = commit('src/renderer/Other.tsx', 'other card renderer change');
  g('checkout', '-qb', 'card/x');
  commit('tools/compare/a.mjs', 'card work');
  const tip = commit('tools/compare/b.mjs', 'card rework');
  g('checkout', '-q', 'lime/local');
  if (mergeHow === 'no-ff') g('merge', '-q', '--no-ff', '-m', 'merge card/x', 'card/x'); else g('merge', '-q', '--ff-only', 'card/x');
  return { dir, otherCard, landed: g('rev-parse', 'HEAD'), tip };
}

test('a merged card whose recorded head is its base (already on the target) is judged on its own commits only', () => {
  const { dir, otherCard, landed } = baseHeadRepo('ff');
  assert.deepEqual(branchChangedFiles(dir, 'card/x', otherCard, [landed.slice(0, 9)]).sort(), ['tools/compare/a.mjs', 'tools/compare/b.mjs']);
});

test('the same holds for a merge commit recorded as the landed sha', () => {
  const { dir, otherCard, landed } = baseHeadRepo('no-ff');
  assert.deepEqual(branchChangedFiles(dir, 'card/x', otherCard, [landed]).sort(), ['tools/compare/a.mjs', 'tools/compare/b.mjs']);
});

test('an unmerged branch whose renderer change is in its base (already on the target) has no renderer file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotgate-open-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  const commit = (file, msg) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), msg); g('add', '-A'); g('commit', '-qm', msg); return g('rev-parse', 'HEAD'); };
  g('init', '-q', '-b', 'main'); commit('README.md', 'base');
  g('checkout', '-qb', 'lime/local');
  commit('src/renderer/Other.tsx', 'other card renderer change');
  g('checkout', '-qb', 'card/x');
  const tip = commit('tools/compare/a.mjs', 'card work');
  assert.deepEqual(branchChangedFiles(dir, 'card/x', tip), ['tools/compare/a.mjs']);
});
