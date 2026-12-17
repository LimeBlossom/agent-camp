'use strict';

require('../test-support/fixture-identity.cjs');

/** Card 912: testsReady at a head whose new tests already pass is refused, naming the red commit or telling the worker to split. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { redOnBaseReopen } = loadTs('src/main/taskPatch.ts');
const { redOnBase } = loadTs('src/main/redOnBase.ts');

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const RED_SHA = '6f7133fd4aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const FILES = ['test/a.test.cjs'];

const card = (over = {}) => ({ id: 'c1', status: 'doing', testsReady: { branch: 'b', worktree: '/tmp/wt', head: HEAD, then: 'implement', uncovered: [] }, ...over });
const redRun = (over = {}) => ({ red: true, testsOnly: false, files: FILES, output: 'not ok 1', ...over });

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tfr-912-'));
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 1;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'w');
  return { dir, g };
}
const TEST_SRC = "const t=require('node:test');const a=require('node:assert');t('v',()=>{a.equal(require('../src/v.cjs')(),2);});\n";
const FIX_SRC = 'module.exports = () => 2;\n';

test('red test commit then fix commit: the fix head is green and names the red commit', async () => {
  const { dir, g } = repo();
  try {
    fs.writeFileSync(path.join(dir, 'test/a.test.cjs'), TEST_SRC);
    g('add', '-A'); g('commit', '-q', '-m', 'red test');
    const red = g('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dir, 'src/v.cjs'), FIX_SRC);
    g('add', '-A'); g('commit', '-q', '-m', 'fix');
    const r = await redOnBase(dir, g('rev-parse', 'HEAD'));
    assert.equal(r.red, true);
    assert.deepEqual(r.greenAtHead, { redCommit: red });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('tests and fix in one commit: green at head, no red ancestor to name', async () => {
  const { dir, g } = repo();
  try {
    fs.writeFileSync(path.join(dir, 'test/a.test.cjs'), TEST_SRC);
    fs.writeFileSync(path.join(dir, 'src/v.cjs'), FIX_SRC);
    g('add', '-A'); g('commit', '-q', '-m', 'both');
    const r = await redOnBase(dir, g('rev-parse', 'HEAD'));
    assert.deepEqual(r.greenAtHead, { redCommit: null });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a red head (tests only, no fix) carries no greenAtHead', async () => {
  const { dir, g } = repo();
  try {
    fs.writeFileSync(path.join(dir, 'test/a.test.cjs'), TEST_SRC);
    g('add', '-A'); g('commit', '-q', '-m', 'red test');
    const r = await redOnBase(dir, g('rev-parse', 'HEAD'));
    assert.equal(r.red, true);
    assert.equal(r.greenAtHead, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reopen: green at head with a red commit refuses and names it', () => {
  const r = redOnBaseReopen(card(), HEAD, redRun({ greenAtHead: { redCommit: RED_SHA } }));
  assert.ok(r);
  assert.equal(r.body.testsReady, null);
  assert.match(r.reason, /6f7133fd4/);
  assert.match(r.reason, /already pass/);
});

test('reopen: green at head with no red commit says to split the commit', () => {
  const r = redOnBaseReopen(card(), HEAD, redRun({ greenAtHead: { redCommit: null } }));
  assert.ok(r);
  assert.match(r.reason, /split/);
});

test('reopen: a red head and a coverage card keep their current verdicts', () => {
  assert.equal(redOnBaseReopen(card(), HEAD, redRun()), null);
  const cov = card({ steps: [{ title: 'tests', kind: 'coverage' }, { title: 'code', kind: 'code' }] });
  const r = redOnBaseReopen(cov, HEAD, redRun({ greenAtHead: { redCommit: RED_SHA } }));
  assert.ok(r);
  assert.match(r.reason, /coverage step/);
});
