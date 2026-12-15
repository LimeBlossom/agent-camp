'use strict';
// Send-back 2 of task-20261213-hive-utility-process: main forks the hive host with CAMP_HIVE_HOST=1. Relaunch
// (config:changeHome, app:resetAll, pool relaunch) runs in the host, so a leaked marker made the new Camp main
// load electronBridge as a host with no context and throw at boot.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const LOADER = path.join(root, 'test-support', 'load-ts.cjs');

function runNode(script, env) {
  const r = spawnSync(process.execPath, ['-e', script], { cwd: root, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

test('hive host: electronBridge scrubs CAMP_HIVE_HOST so host children (relaunch, harnesses) do not inherit it', () => {
  const script = `
    const load = require(${JSON.stringify(LOADER)});
    const { setHostContext } = load('src/main/hostElectron.ts');
    setHostContext({ rt: { post() {}, on() {} }, init: { mainPid: 4242, paths: {}, windows: [], displays: [], secrets: {} } });
    const b = load('src/main/electronBridge.ts');
    const child = require('node:child_process').execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.env.CAMP_HIVE_HOST))']).toString();
    console.log(JSON.stringify({ inHiveHost: b.inHiveHost, campPid: b.campPid, env: process.env.CAMP_HIVE_HOST ?? null, child }));
  `;
  const out = runNode(script, { ...process.env, CAMP_HIVE_HOST: '1', ELECTRON_RUN_AS_NODE: '1' });
  assert.equal(out.inHiveHost, true, 'the host still knows it is the host');
  assert.equal(out.campPid, 4242, 'campPid still names main');
  assert.equal(out.env, null, 'marker removed from the host env');
  assert.equal(out.child, 'undefined', 'a child spawned by the host does not see the marker');
});

test('hive host: appImageEnv strips CAMP_HIVE_HOST from a relaunched AppImage env', () => {
  const script = `
    const { appImageEnv } = require(${JSON.stringify(LOADER)})('src/main/campAppImageLaunch.ts');
    console.log(JSON.stringify({ v: appImageEnv().CAMP_HIVE_HOST ?? null }));
  `;
  assert.equal(runNode(script, { ...process.env, CAMP_HIVE_HOST: '1' }).v, null);
});
