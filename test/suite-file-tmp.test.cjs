'use strict';

// tools/run-suite.cjs gives every test file its own temp root, so one file's tmp prune or sweep cannot delete another file's dirs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');

const RUNNER = path.join(__dirname, '..', 'tools', 'run-suite.cjs');

test('two test files in one run see different os.tmpdir() roots, and both are gone afterwards', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-tmp-fixture-'));
  t.after(() => rmTree(dir));
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  for (const name of ['a', 'b']) {
    fs.writeFileSync(path.join(dir, name + '.test.cjs'), `
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
test('records its temp root', () => { fs.writeFileSync(${JSON.stringify(path.join(out, name))}, os.tmpdir()); });
`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'file-tmp-run-'));
  t.after(() => rmTree(tmp));
  const r = spawnSync(process.execPath, [RUNNER, path.join(dir, 'a.test.cjs'), path.join(dir, 'b.test.cjs')], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, NODE_TEST_CONTEXT: undefined }, timeout: 120_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const a = fs.readFileSync(path.join(out, 'a'), 'utf8');
  const b = fs.readFileSync(path.join(out, 'b'), 'utf8');
  assert.notEqual(a, b, 'each file has its own temp root');
  assert.equal(fs.existsSync(a), false, 'file a temp root removed');
  assert.equal(fs.existsSync(b), false, 'file b temp root removed');
});
