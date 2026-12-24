'use strict';

// A busy machine's process table passes spawnSync's 1 MiB default, and the orphan probe then lost its own processes,
// listed last. A stand-in ps puts a long row first, so only the probe under test sees the big table.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');

const ROOT = path.join(__dirname, '..');
const TABLE_BYTES = 2 * 1024 * 1024;
const NO_SUCH_PID = 999999999;

test('the orphan probe finds its processes past 1 MiB of ps output', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'long-ps-'));
  t.after(() => rmTree(dir));
  const ps = execFileSync('sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(dir, 'row'), `${NO_SUCH_PID} 0 S ${'x'.repeat(TABLE_BYTES)}\n`);
  fs.writeFileSync(path.join(dir, 'ps'), `#!/bin/sh\ncat '${path.join(dir, 'row')}'\nexec '${ps}' "$@"\n`, { mode: 0o755 });
  const run = spawn(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern', 'approved-merge timeout test', path.join(ROOT, 'test', 'test-process-orphans.test.cjs')], {
    cwd: ROOT, env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, NODE_TEST_CONTEXT: undefined }
  });
  let out = '';
  run.stdout.on('data', (chunk) => { out += chunk; });
  run.stderr.on('data', (chunk) => { out += chunk; });
  const code = await new Promise((r) => run.on('close', r));
  assert.equal(code, 0, out.slice(-3000));
  assert.match(out, /^# pass 1$/m);
});
