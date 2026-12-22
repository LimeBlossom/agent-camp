'use strict';
// Card 472: the codex proxy test made its folder before startJailProxy and registered cleanup after it, so a rejected
// start (a TMPDIR deep enough to overflow the unix socket path) left agent-jail-codex-proxy-* behind in TMPDIR.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SOCKET_PATH_OVERFLOW_PAD = 'p'.repeat(120);

test('agent-jail-codex.test.cjs leaves nothing in TMPDIR even when the proxy cannot start', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-leak-472-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const deep = path.join(root, SOCKET_PATH_OVERFLOW_PAD);
  fs.mkdirSync(deep);
  const env = { ...process.env, TMPDIR: deep, JAIL_TEST_TMP: deep };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--test', path.join(__dirname, 'agent-jail-codex.test.cjs')], { env, encoding: 'utf8' });
  assert.deepEqual(fs.readdirSync(deep), [], r.stdout.slice(-600));
});
