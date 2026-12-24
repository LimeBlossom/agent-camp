'use strict';
// A unix socket path holds 107 bytes; the gate's per-run TMPDIR once left the tests too little of it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const loadTs = require('../test-support/load-ts.cjs');

const { openSuiteTmp } = loadTs('src/main/suiteTmp.ts');
const PRELOAD = path.resolve(__dirname, '..', 'test-support', 'tmp-cleanup.cjs');
const DEEP = 'd'.repeat(90);

test('a test file under a deep run TMPDIR can still bind a socket, and its plain mkdir is still reported', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'md-room-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const runTmp = path.join(base, DEEP);
  fs.mkdirSync(runTmp);
  const inner = path.join(base, 'inner.test.cjs');
  fs.writeFileSync(inner, [
    "const test = require('node:test');",
    "const fs = require('node:fs');",
    "const net = require('node:net');",
    "const os = require('node:os');",
    "const path = require('node:path');",
    "test('binds', async () => {",
    "  fs.mkdirSync(path.join(os.tmpdir(), 'md-plain'));",
    "  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-helper-acceptance-'));",
    "  const sock = path.join(dir, 'camp.sock');",
    "  const server = net.createServer();",
    "  await new Promise((ok, bad) => server.once('error', bad).listen(sock, ok));",
    "  const whole = fs.existsSync(sock);",
    "  await new Promise((done) => server.close(done));",
    "  if (!whole) throw new Error('socket path was cut short: ' + sock);",
    "});"
  ].join('\n'));
  const env = { ...process.env, TMPDIR: runTmp };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--require', PRELOAD, '--test', inner], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(fs.readdirSync(runTmp).filter((n) => n.startsWith('md-') || n === 'md'), ['md-plain']);
});

test('the run removes the /tmp file root of a test process that was killed before it could', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'md-room-parent-'));
  const left = fs.mkdtempSync('/tmp/camp-file-');
  t.after(() => { for (const dir of [parent, left]) fs.rmSync(dir, { recursive: true, force: true }); });
  const tmp = openSuiteTmp(parent, path.resolve(__dirname, '..'), parent);
  fs.writeFileSync(tmp.env.CAMP_SUITE_TMP_LEDGER, left + '\n');
  assert.deepEqual(tmp.finish(), { leaks: [], realLeaks: [] });
  assert.equal(fs.existsSync(left), false);
});
