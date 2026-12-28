'use strict';
// tools/camp-restart accepts a start only when the app-start row's pid owns SingletonLock, which names Electron main.
// The row is written in the hive host, whose own pid never matches: on 12-21 a good restart was reported as failed.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const LOADER = path.join(root, 'test-support', 'load-ts.cjs');
const MAIN_PID = 4242;
const TOKEN = 'a'.repeat(32);
const SHA = 'b'.repeat(40);
const WINDOW_ID = 77;

test('hive host: the app-start row of an external restart carries main\'s pid, not the host\'s', () => {
  // Runs the real logCampStartup over the real bridge and row writer; the rest of mainServices' graph is stubbed.
  const script = `
    const fs = require('node:fs');
    const ts = require('typescript');
    const load = require(${JSON.stringify(LOADER)});
    const { setHostContext } = load('src/main/hostElectron.ts');
    setHostContext({ rt: { post() {}, on() {} }, init: { mainPid: ${MAIN_PID}, argv: [], version: '1.0.0', appPath: '/app', isPackaged: true, paths: { userData: '/data/camp', appData: '/data' }, windows: [], displays: [], secrets: {} } });
    const { app, campPid, inHiveHost } = load('src/main/electronBridge.ts');
    const { recordCampRestartStartup } = load('src/main/campRestart.ts');
    const ast = ts.createSourceFile('mainServices.ts', fs.readFileSync('src/main/mainServices.ts', 'utf8'), ts.ScriptTarget.Latest, true);
    const fn = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name && n.name.text === 'logCampStartup');
    const code = ts.transpileModule(fn.getText(ast).replace(/^export /, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const rows = [];
    const bindings = {
      app, campPid, recordCampRestartStartup,
      readCampBuildSha: () => ${JSON.stringify(SHA)},
      externalStartupToken: ${JSON.stringify(TOKEN)},
      hive: { appendLog: (row) => rows.push(row), flushWritesSync() {}, backfillFocusOnStartup: () => 0 },
      mailCampBoss() {}, checkOrphanLaunchers: async () => {}, defaultUserData: () => '/data/camp', modelCatalogWarnings: () => [], readConfig: () => ({}),
      guardAgainstCrash() {}, setTimeout() {}, FOCUS_BACKFILL_DELAY_MS: 0
    };
    new Function(...Object.keys(bindings), code + '\\nreturn logCampStartup;')(...Object.values(bindings))(undefined, ${WINDOW_ID});
    console.log(JSON.stringify({ inHiveHost, hostPid: process.pid, rows }));
  `;
  const r = spawnSync(process.execPath, ['-e', script], { cwd: root, env: { ...process.env, CAMP_HIVE_HOST: '1', ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.inHiveHost, true);
  assert.notEqual(out.hostPid, MAIN_PID);
  const starts = out.rows.filter((row) => row.kind === 'app-start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].pid, MAIN_PID, 'camp-restart compares this pid with the SingletonLock owner');
  assert.equal(starts[0].externalRestartToken, TOKEN);
  assert.equal(starts[0].sha, SHA);
  assert.equal(starts[0].windowId, WINDOW_ID);
});
