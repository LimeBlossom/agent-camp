'use strict';
// The hive host is a utilityProcess forked with no arguments, so restart flags read from its own process.argv were
// lost: app-start carried no restartToken, and the restart watchdog killed every good build and rolled back.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const LOADER = path.join(root, 'test-support', 'load-ts.cjs');
const RESTART_ARGS = ['--camp-restart-token=8a25d1f2-381b-4b7a-8bdc-e56f5482bb68', '--camp-restart-old-sha=' + 'a'.repeat(40), '--camp-restart-expected-sha=' + 'b'.repeat(40)];

test('hive host: campArgv is main\'s argv from the init snapshot, and restart flags parse from it', () => {
  const script = `
    const load = require(${JSON.stringify(LOADER)});
    const { setHostContext } = load('src/main/hostElectron.ts');
    setHostContext({ rt: { post() {}, on() {} }, init: { mainPid: 4242, argv: ${JSON.stringify(RESTART_ARGS)}, paths: {}, windows: [], displays: [], secrets: {} } });
    const b = load('src/main/electronBridge.ts');
    const { readCampRestartArgs } = load('src/main/campRestart.ts');
    console.log(JSON.stringify({ argv: b.campArgv, restart: readCampRestartArgs(b.campArgv) }));
  `;
  const r = spawnSync(process.execPath, ['-e', script], { cwd: root, env: { ...process.env, CAMP_HIVE_HOST: '1', ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.deepEqual(out.argv, RESTART_ARGS);
  assert.equal(out.restart.token, '8a25d1f2-381b-4b7a-8bdc-e56f5482bb68');
  assert.equal(out.restart.expectedSha, 'b'.repeat(40));
});

test('main modules read Camp\'s arguments through campArgv, never process.argv.slice(1)', () => {
  const dir = path.join(root, 'src', 'main');
  const allowed = new Set(['electronBridge.ts', 'mainShell.ts']);
  const offenders = fs.readdirSync(dir).filter((f) => f.endsWith('.ts') && !allowed.has(f))
    .filter((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('process.argv.slice(1)'));
  assert.deepEqual(offenders, [], 'in the hive host process.argv holds no Camp arguments; import campArgv from electronBridge');
});
