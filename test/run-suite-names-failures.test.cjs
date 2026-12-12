'use strict';
// Card 2429: tools/run-suite.cjs must name every failing test and its file at the end of the run, and keep the TAP.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const runner = path.join(__dirname, '..', 'tools', 'run-suite.cjs');

function runFixture(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-suite-fixture-'));
  const file = path.join(dir, 'fixture.test.cjs');
  fs.writeFileSync(file, body);
  const r = spawnSync(process.execPath, [runner, file], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  fs.rmSync(dir, { recursive: true, force: true });
  return { r, file, out: `${r.stdout}\n${r.stderr}` };
}

test('a failing test is named with its file in the final summary and the TAP path is printed', () => {
  const { r, file, out } = runFixture(
    "const t = require('node:test');\nt.describe('grp', () => {\n  t.it('passes fine', () => {});\n  t.it('flaky needle test', () => { throw new Error('boom'); });\n});\n");
  assert.notStrictEqual(r.status, 0);
  const summary = out.slice(out.lastIndexOf('FAILED TESTS'));
  assert.ok(out.includes('FAILED TESTS'), out.slice(-800));
  assert.ok(summary.includes('flaky needle test'), summary);
  assert.ok(summary.includes(file), summary);
  assert.ok(!summary.includes('passes fine'), summary);
  const m = /full TAP: (\S+\.tap)/.exec(out);
  assert.ok(m, 'TAP path printed');
  assert.ok(fs.readFileSync(m[1], 'utf8').includes('not ok'));
  // The kept TAP is the runner's own file, not a test's leak, so the real-temp note must not name it.
  const note = out.split('\n').find((l) => l.startsWith('note: new Camp-named entries')) || '';
  assert.ok(!note.includes(path.basename(m[1])), note);
  fs.rmSync(m[1], { force: true });
});

test('a passing suite prints no failure summary', () => {
  const { r, out } = runFixture("require('node:test')('fine', () => {});\n");
  assert.strictEqual(r.status, 0, out.slice(-800));
  assert.ok(!out.includes('FAILED TESTS'));
});
