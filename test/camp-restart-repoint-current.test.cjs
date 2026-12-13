'use strict';

// Card 3074: a watchdog rollback must not leave current.AppImage on the build that failed to start,
// or the next restart retries it. A newer build installed meanwhile is never downgraded.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const OLD_SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);
const NEWER_SHA = 'c'.repeat(40);

function install(t, currentSha) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-repoint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'builds'));
  const image = (sha) => path.join(dir, 'builds', `PokeCamp-${sha}.AppImage`);
  for (const sha of [OLD_SHA, NEW_SHA, NEWER_SHA]) fs.writeFileSync(image(sha), '', { mode: 0o755 });
  fs.symlinkSync(image(currentSha), path.join(dir, 'current.AppImage'));
  return { dir, image, current: path.join(dir, 'current.AppImage') };
}

const clock = { now: 0 };
const options = (overrides) => ({
  token: 'restart-test-token',
  execPath: '/fixture/current.AppImage',
  rollbackPath: '/fixture/builds/old.AppImage',
  expectedSha: NEW_SHA,
  timeoutMs: 20,
  waitForOldExit: async () => {},
  launch: async () => {},
  stopReplacement: async () => {},
  verifyRollback: async () => true,
  readStartupEvents: () => [],
  now: () => clock.now,
  wait: async () => { clock.now += 10; },
  fileFailure: () => {},
  ...overrides
});

test('repointFailedCurrent moves current.AppImage off the failed build', (t) => {
  const { repointFailedCurrent } = loadTs('src/main/campRestart.ts');
  const fx = install(t, NEW_SHA);
  assert.equal(repointFailedCurrent(fx.current, NEW_SHA, fx.image(OLD_SHA)), true);
  assert.equal(fs.realpathSync(fx.current), fs.realpathSync(fx.image(OLD_SHA)));
});

test('repointFailedCurrent leaves a newer installed build alone', (t) => {
  const { repointFailedCurrent } = loadTs('src/main/campRestart.ts');
  const fx = install(t, NEWER_SHA);
  assert.equal(repointFailedCurrent(fx.current, NEW_SHA, fx.image(OLD_SHA)), false);
  assert.equal(fs.realpathSync(fx.current), fs.realpathSync(fx.image(NEWER_SHA)));
});

test('the watchdog repoints after a rollback launch, not before and not on success', async (t) => {
  const { runCampRestartWatchdog } = loadTs('src/main/campRestart.ts');
  const order = [];
  await runCampRestartWatchdog(options({
    launch: async (p) => { order.push(p.includes('builds') ? 'launch-rollback' : 'launch-new'); },
    repointCurrent: () => { order.push('repoint'); }
  }));
  assert.deepEqual(order, ['launch-new', 'launch-rollback', 'repoint']);

  const started = [];
  await runCampRestartWatchdog(options({
    readStartupEvents: () => [{ kind: 'app-start', restartToken: 'restart-test-token', sha: NEW_SHA }],
    repointCurrent: () => { started.push('repoint'); }
  }));
  assert.deepEqual(started, []);
});
