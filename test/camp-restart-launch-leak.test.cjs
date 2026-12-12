'use strict';

// A throw after a successful launch keeps the real launch report, and no camp-launch-* dir outlives
// the watchdog (card lovaju).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const NEW_SHA = 'b'.repeat(40);
const OLD_SHA = 'a'.repeat(40);

test('a throw while watching keeps the launch report and disposes it', async () => {
  const { runCampRestartWatchdog } = loadTs('src/main/campRestart.ts');
  const bodies = [];
  let disposed = 0;
  await runCampRestartWatchdog({
    token: 'tok', execPath: '/x/PokeCamp-' + NEW_SHA + '.AppImage', rollbackPath: '/x/PokeCamp-' + OLD_SHA + '.AppImage',
    expectedSha: NEW_SHA, timeoutMs: 20, waitForOldExit: async () => {}, stopReplacement: async () => {},
    verifyRollback: async () => true,
    launch: async (p) => p.includes(NEW_SHA)
      ? { describe: () => 'exited with code 127; stderr tail: libfoo', dispose: () => { disposed++; } } : undefined,
    readStartupEvents: () => { throw new Error('log unreadable'); },
    now: () => 0, wait: async () => {}, fileFailure: (_s, body) => bodies.push(body)
  });
  assert.match(bodies[0], /exited with code 127; stderr tail: libfoo/);
  assert.match(bodies[0], /log unreadable/);
  assert.equal(disposed, 1);
});

test('the real launcher leaves no camp-launch dir once the report is disposed', async (t) => {
  const { launchAppImage } = loadTs('src/main/campAppImageLaunch.ts');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-launch-leak-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const image = path.join(scratch, 'PokeCamp-fixture.AppImage');
  fs.writeFileSync(image, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  const priorTmp = process.env.TMPDIR;
  const tmpRoot = path.join(scratch, 'tmp');
  fs.mkdirSync(tmpRoot);
  process.env.TMPDIR = tmpRoot;
  t.after(() => { if (priorTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = priorTmp; });
  const report = await launchAppImage(image, []);
  assert.equal(fs.readdirSync(tmpRoot).filter((n) => n.startsWith('camp-launch-')).length, 1);
  report.dispose();
  assert.deepEqual(fs.readdirSync(tmpRoot), []);
});
