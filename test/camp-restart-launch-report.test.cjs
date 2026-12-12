'use strict';

// Camp restart launch failures leave their cause behind: the failed replacement's AppImage path,
// exit status and stderr tail go into the watchdog outcome (log.jsonl and camp-failures/). The
// 12-08 23:14 CST restart of 66c086d5 left only "did not start"; the rollback itself then took
// 100 s to log app-start, past the old 60 s ready deadline.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const NEW_SHA = 'b'.repeat(40);
const OLD_SHA = 'a'.repeat(40);

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-launch-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a replacement that exits at launch has its path, exit code and stderr tail in the outcome', async (t) => {
  const { runCampRestartWatchdog } = loadTs('src/main/campRestart.ts');
  const { deliverWatchdogOutcome } = loadTs('src/main/campFailureDrop.ts');
  const root = tmp(t);
  let now = 0;
  await runCampRestartWatchdog({
    token: 'tok', execPath: '/fixture/builds/PokeCamp-' + NEW_SHA + '.AppImage',
    rollbackPath: '/fixture/builds/PokeCamp-' + OLD_SHA + '.AppImage', expectedSha: NEW_SHA, timeoutMs: 20,
    waitForOldExit: async () => {}, stopReplacement: async () => {}, verifyRollback: async () => true,
    launch: async (p) => p.includes(NEW_SHA)
      ? { describe: () => p + ' exited with code 127; stderr tail: libfoo.so: cannot open shared object file' }
      : undefined,
    readStartupEvents: () => [], now: () => now, wait: async () => { now += 10; },
    fileFailure: (subject, body) => deliverWatchdogOutcome(root, subject, body)
  });
  const row = fs.readFileSync(path.join(root, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    .find((r) => r.kind === 'camp-restart-watchdog');
  assert.match(row.body, /exited with code 127/);
  assert.match(row.body, /libfoo\.so: cannot open shared object file/);
  assert.match(row.body, new RegExp('PokeCamp-' + NEW_SHA + '\\.AppImage'));
  const drop = fs.readdirSync(path.join(root, 'camp-failures'))[0];
  assert.match(fs.readFileSync(path.join(root, 'camp-failures', drop), 'utf8'), /exited with code 127/);
});

test('the real launcher reports a build that dies at once with its exit code and stderr tail', async (t) => {
  const { launchAppImage } = loadTs('src/main/campAppImageLaunch.ts');
  const dir = tmp(t);
  const image = path.join(dir, 'PokeCamp-fixture.AppImage');
  fs.writeFileSync(image, '#!/bin/sh\necho boom-line-one >&2\necho boom-last-line >&2\nexit 3\n', { mode: 0o755 });
  const report = await launchAppImage(image, []);
  t.after(() => report.dispose?.());
  assert.ok(report && typeof report.describe === 'function', 'launchAppImage resolves a report');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const text = report.describe();
  assert.match(text, /exited with code 3/);
  assert.match(text, /boom-last-line/);
  assert.ok(text.includes(image), 'names the AppImage path');
});

test('the ready deadline outlasts a loaded-machine boot (rollback took 102 s on 12-08)', () => {
  const { CAMP_READY_TIMEOUT_MS } = loadTs('src/main/campRestart.ts');
  assert.ok(CAMP_READY_TIMEOUT_MS >= 150_000);
});

test('the stderr temp dir is removed once the watchdog has read it, on failure and on success', async (t) => {
  const { launchAppImage } = loadTs('src/main/campAppImageLaunch.ts');
  const { runCampRestartWatchdog } = loadTs('src/main/campRestart.ts');
  const dir = tmp(t);
  const image = path.join(dir, 'PokeCamp-fixture.AppImage');
  fs.writeFileSync(image, '#!/bin/sh\necho boom >&2\nexit 3\n', { mode: 0o755 });
  const left = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('camp-launch-') && !n.startsWith('camp-launch-report-') && !n.startsWith('camp-launch-fds-') && !n.startsWith('camp-launch-bound-'));
  const before = new Set(left());
  const fresh = () => left().filter((n) => !before.has(n));
  const run = async (events) => {
    let now = 0;
    await runCampRestartWatchdog({
      token: 'tok', execPath: image, rollbackPath: image, expectedSha: NEW_SHA, timeoutMs: 20,
      waitForOldExit: async () => {}, stopReplacement: async () => {}, verifyRollback: async () => true,
      launch: (p) => launchAppImage(p, []), readStartupEvents: () => events, now: () => now, wait: async () => { now += 10; },
      fileFailure: () => {}
    });
  };
  await run([]);
  assert.deepEqual(fresh(), [], 'failed launch and rollback leave no camp-launch-* dir');
  await run([{ kind: 'app-start', restartToken: 'tok', sha: NEW_SHA }]);
  assert.deepEqual(fresh(), [], 'a successful launch leaves none either');
});
