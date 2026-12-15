'use strict';

// Card 852: the gate passes a per-test timeout, so a test that never settles fails red in seconds, naming itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { suiteTestArgs, SUITE_TEST_TIMEOUT_MS, parseRun } = loadTs('src/main/campMergeSuite.ts');

test('the gate suite args carry the per-test timeout', () => {
  assert.ok(suiteTestArgs().includes(`--test-timeout=${SUITE_TEST_TIMEOUT_MS}`));
  assert.ok(SUITE_TEST_TIMEOUT_MS <= 300000);
});


test('npm test runs the suite script', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node tools/run-suite.cjs');
});

test('a test that never settles fails red naming its file, in well under a minute', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'per-test-timeout-'));
  try {
    fs.writeFileSync(path.join(dir, 'hang.test.cjs'), "const test = require('node:test');\ntest('never settles', () => new Promise(() => { setInterval(() => {}, 1000); }));\ntest('fine', () => {});\n");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const started = Date.now();
    const run = spawnSync(process.execPath, suiteTestArgs(['hang.test.cjs'], 1000), { cwd: dir, env, encoding: 'utf8', timeout: 45000 });
    assert.ok(Date.now() - started < 30000);
    const parsed = parseRun(dir, run.stdout, run.status);
    assert.equal(run.status, 1);
    assert.ok(parsed.failures.length > 0);
    assert.match(parsed.failures[0].label, /hang\.test\.cjs/);
    assert.equal(parsed.failures[0].comparable, false, 'a hang is never excused as also failing on the target');
    assert.match(parsed.failures[0].message, /timed out/);
  } finally { rmTree(dir); }
});

test('tools/run-suite.cjs (npm test) fails a hung test red in seconds, and defaults to the gate constant', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-timeout-852-run-'));
  const privateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-timeout-852-tmp-'));
  try {
    const hang = path.join(dir, 'hang.test.cjs');
    fs.writeFileSync(hang, "require('node:test')('never settles', () => new Promise(() => setInterval(() => {}, 1000)));\n");
    const env = { ...process.env, CAMP_SUITE_TEST_TIMEOUT_MS: '1000', TMPDIR: privateTmp };
    delete env.NODE_TEST_CONTEXT;
    const started = Date.now();
    const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'run-suite.cjs'), hang], { env, encoding: 'utf8', timeout: 60000 });
    assert.ok(Date.now() - started < 45000, 'the timeout fires well before the 1800 s suite bound');
    assert.notEqual(run.status, 0);
    assert.match(run.stdout + run.stderr, /timed out/);
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'tools', 'run-suite.cjs'), 'utf8'), /SUITE_TEST_TIMEOUT_MS\b/, 'default comes from the shared constant');
  } finally { rmTree(dir); rmTree(privateTmp); }
});
