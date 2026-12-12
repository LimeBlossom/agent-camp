'use strict';

// A healthy replacement keeps running and keeps writing stderr; the launch capture must stay
// bounded and its temp dir must go once the watchdog has its outcome.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-launch-bound-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function launchDirs(base) { return fs.readdirSync(base).filter((n) => n.startsWith('camp-launch-')); }

test('a build that keeps writing stderr leaves a capture no bigger than the cap, and dispose removes its dir', async (t) => {
  const { launchAppImage, STDERR_CAPTURE_BYTES } = loadTs('src/main/campAppImageLaunch.ts');
  const dir = tmp(t);
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => { if (prevTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmp; });
  const image = path.join(dir, 'PokeCamp-fixture.AppImage');
  const lines = Math.ceil((STDERR_CAPTURE_BYTES * 4) / 100);
  fs.writeFileSync(image, '#!/bin/sh\ni=0\nwhile [ $i -lt ' + lines + ' ]; do echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx >&2; i=$((i+1)); done\nsleep 1\n', { mode: 0o755 });
  const report = await launchAppImage(image, []);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const [d] = launchDirs(dir);
  assert.ok(d, 'capture dir exists while the report is live');
  const size = fs.statSync(path.join(dir, d, 'stderr.log')).size;
  assert.ok(size <= STDERR_CAPTURE_BYTES, 'stderr capture is ' + size + ' bytes, cap ' + STDERR_CAPTURE_BYTES);
  assert.ok(size > 0);
  report.dispose();
  assert.deepEqual(launchDirs(dir), []);
});

test('the watchdog disposes the report on a healthy start and after a failed one', async (t) => {
  const { runCampRestartWatchdog } = loadTs('src/main/campRestart.ts');
  for (const healthy of [true, false]) {
    let disposed = 0;
    let now = 0;
    await runCampRestartWatchdog({
      token: 'tok', execPath: '/f/PokeCamp-' + 'b'.repeat(40) + '.AppImage', rollbackPath: '/f/PokeCamp-' + 'a'.repeat(40) + '.AppImage',
      expectedSha: 'b'.repeat(40), timeoutMs: 20,
      waitForOldExit: async () => {}, stopReplacement: async () => {}, verifyRollback: async () => true,
      launch: async (p) => (p.includes('b'.repeat(40)) ? { describe: () => 'x', dispose: () => { disposed += 1; } } : undefined),
      readStartupEvents: () => (healthy ? [{ kind: 'app-start', restartToken: 'tok', sha: 'b'.repeat(40) }] : []),
      now: () => now, wait: async () => { now += 10; }, fileFailure: () => {}
    });
    assert.equal(disposed, 1, healthy ? 'healthy start disposes' : 'failed start disposes');
  }
});
