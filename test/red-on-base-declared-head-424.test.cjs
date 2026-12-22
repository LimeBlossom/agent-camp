'use strict';

// Card 424: the base check runs at the declared head, never the worktree HEAD. A tests commit T with the fix F on top,
// the worktree at F: declaring T is red on the base and accepted; declaring F is green at head and refused.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
require('../test-support/fixture-identity.cjs');
const { redOnBase } = loadTs('src/main/redOnBase.ts');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rob-424-'));
  t.after(() => rmTree(dir));
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 1;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'w/card');
  fs.writeFileSync(path.join(dir, 'test/v.test.cjs'), "const t = require('node:test'); const a = require('node:assert'); t('v', () => a.equal(require('../src/v.cjs')(), 2));\n");
  g('add', '-A'); g('commit', '-q', '-m', 'tests');
  const T = g('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 2;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'fix');
  const F = g('rev-parse', 'HEAD');
  return { dir, T, F };
}

test('declaring the tests commit T with the worktree at F is red on the base and tests-only', async (t) => {
  const { dir, T, F } = fixture(t);
  assert.equal(spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), F);
  const res = await redOnBase(dir, T);
  assert.equal(res.red, true);
  assert.equal(res.testsOnly, true);
  assert.equal(res.greenAtHead, undefined);
});

test('declaring the fix commit F is still refused: red on base but green at the declared head', async (t) => {
  const { dir, T, F } = fixture(t);
  const res = await redOnBase(dir, F);
  assert.equal(res.red, true);
  assert.equal(res.testsOnly, false);
  assert.deepEqual(res.greenAtHead, { redCommit: T });
});
