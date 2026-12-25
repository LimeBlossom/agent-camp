'use strict';

/**
 * A terminal running a CLI installer is not an agent. Camp once started the Node
 * installer by itself at boot and typed its start text into the sudo password
 * prompt. Every tool here is a stub: nothing is downloaded and sudo never runs.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { spawnWith, noop } = require('../test-support/spawn-agent-process.cjs');

const { buildMissingCliScript } = loadTs('src/main/cliInstall.ts');
const { PtyManager } = loadTs('src/main/pty.ts');

const INSTALLER = {
  version: 'v24.19.0', npmVersion: '11.0.0', file: 'node-v24.19.0-linux-x64.tar.xz',
  url: 'stubbed-download', sha256: 'a'.repeat(64), kind: 'tar'
};

/** Stub curl/sha256sum/npm, and a sudo that asks for a password and records what it reads. */
function stubs(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-term-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = path.join(dir, 'sudo-stdin');
  const tool = (name, body) => fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  const installed = path.join(dir, 'installer-ran');
  // The native installer is `curl … | bash`, so curl prints what bash then runs.
  tool('curl', `echo ": > '${installed}'"`);
  tool('sha256sum', 'exit 0');
  tool('npm', `: > '${installed}'`);
  tool('sudo', `printf 'Password:'\nread -r pw\nprintf '%s' "$pw" > '${record}'`);
  // Set inside the script, so a login shell's profile cannot put the real tools first.
  const script = (body) => `export PATH='${dir}':/usr/bin:/bin\n${body}`;
  return { dir, record, installed, script };
}

const nodeScript = () => buildMissingCliScript('claude', 'claude', false, 'linux', INSTALLER);

for (const [name, stdin] of [['no input', ''], ['text Camp would type', 'Read your inbox and start the card\n'], ['a bare Enter', '\n']]) {
  test(`the installer stops before sudo on ${name}`, { skip: process.platform === 'win32' }, (t) => {
    const s = stubs(t);
    const run = spawnSync('/bin/sh', ['-c', s.script(nodeScript())], { input: stdin, encoding: 'utf8' });
    assert.equal(fs.existsSync(s.record), false, run.stdout);
    assert.notEqual(run.status, 0);
    assert.match(run.stdout, /Nothing was installed/);
  });
}

test('a person typing y gets the sudo install', { skip: process.platform === 'win32' }, (t) => {
  const s = stubs(t);
  const run = spawnSync('/bin/sh', ['-c', s.script(nodeScript())], { input: 'y\nhunter2\n', encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout);
  assert.equal(fs.readFileSync(s.record, 'utf8'), 'hunter2');
});

for (const [rung, npm] of [['npm', true], ['native', false]]) {
  for (const platform of ['linux', 'darwin']) {
    test(`the ${platform} ${rung} installer runs only after y`, { skip: process.platform === 'win32' }, (t) => {
      const s = stubs(t);
      const script = s.script(buildMissingCliScript('claude', 'claude', npm, platform));
      const unasked = spawnSync('/bin/sh', ['-c', script], { input: 'Read your inbox\n', encoding: 'utf8' });
      assert.equal(fs.existsSync(s.installed), false, unasked.stdout);
      const asked = spawnSync('/bin/sh', ['-c', script], { input: 'y\n', encoding: 'utf8' });
      assert.equal(fs.existsSync(s.installed), true, asked.stdout);
    });
  }
}

// cmd.exe cannot run here, so the order of the one-line script's steps is what is checked.
for (const [rung, npm, node] of [['npm', true, null], ['native', false, null], ['Node', false, { ...INSTALLER, file: 'node.msi', kind: 'msi' }]]) {
  test(`the Windows ${rung} installer asks before anything runs`, () => {
    const script = buildMissingCliScript('claude', 'claude', npm, 'win32', node);
    const asks = script.indexOf('findstr /i /x /c:__go=y');
    assert.ok(asks >= 0, script);
    const command = /& echo {5}(.+?) & echo /.exec(script)[1];
    const runs = script.indexOf(` & ${command} & `);
    assert.ok(runs > asks, script);
    if (node) assert.ok(script.indexOf(node.url) > asks, script);
  });
}

test('Camp cannot type into an installer terminal; a person can', { skip: process.platform === 'win32' }, async (t) => {
  const s = stubs(t);
  const ptys = new PtyManager();
  const exited = new Promise((resolve) => ptys.setExitHandler((_id, code) => resolve(code)));
  const res = ptys.spawn({ id: 'i', cwd: s.dir, command: 'sh', cols: 80, rows: 24, shellScript: s.script('sudo true') });
  assert.equal(res.ok, true, res.error);
  t.after(() => ptys.kill('i'));
  const typed = ptys.write('i', 'agent start message\r');
  assert.equal(typed.ok, false);
  assert.match(typed.error, /installer/);
  assert.equal(ptys.writeKeys('i', 'person\r').ok, true);
  await exited;
  assert.equal(fs.readFileSync(s.record, 'utf8'), 'person');
});

test('waiting for an install resolves with the relaunch, or with the terminal closing', async () => {
  const wait = loadTs('src/main/installWait.ts');
  assert.equal(await wait.installSettled('none'), null);
  wait.beginInstall('p');
  const waiting = wait.installSettled('p');
  wait.settleInstall('p', { ok: true, kickoff: 'go' });
  assert.deepEqual(await waiting, { ok: true, kickoff: 'go' });
  assert.equal(await wait.installSettled('p'), null);
});

/** Production source with its module scope replaced: names in `bindings` are real, the rest do nothing. */
function lift(name, pick, bindings) {
  const file = path.join(__dirname, '..', 'src', name);
  const ast = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  let found;
  const visit = (n) => { found ??= pick(n, ast); if (!found) ts.forEachChild(n, visit); };
  visit(ast);
  assert.ok(found, name);
  const code = ts.transpileModule(`const lifted = ${found.getText(ast).replace(/^export\s+/, '')};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const scope = new Proxy(bindings, {
    has: (o, k) => typeof k === 'string' && k !== 'lifted' && (k in o || !(k in globalThis)),
    get: (o, k) => (typeof k === 'symbol' ? undefined : k in o ? o[k] : noop)
  });
  return new Function('scope', `with (scope) { ${code} return lifted; }`)(scope);
}
const named = (name) => (n) => (ts.isFunctionDeclaration(n) && n.name?.text === name ? n : undefined);
const exitHandler = (n, ast) => (ts.isCallExpression(n) && n.expression.getText(ast) === 'ptyManager.setExitHandler' ? n.arguments[0] : undefined);
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

for (const [rung, command, waits] of [['auto-run', 'npm install -g x', true], ['manual', undefined, false]]) {
  test(`a spawn on the ${rung} rung ${waits ? 'makes' : 'does not make'} later typing wait for the install`, async () => {
    const wait = loadTs('src/main/installWait.ts');
    const spawn = spawnWith({
      readConfig: () => ({}), isLocalOnlyAgent: () => false, expandTilde: (p) => p, inferAgentProvider: () => 'claude',
      hive: { registry: () => ({ agents: {} }), enabled: () => false }, pendingInstallRelaunch: new Map(),
      ptyManager: { isCommandAvailable: () => false, spawn: () => ({ ok: true }), commandPath: () => '' },
      chooseInstallRung: () => ({ kind: command ? 'npm' : 'manual', command }), beginInstall: wait.beginInstall,
      creditsOnlyAnchors: () => ({}), creditsOnlySpawnCheck: () => ({ ok: true })
    });
    const id = `spawn-${rung}`;
    assert.equal((await spawn({ id, cwd: '/x', command: 'claude' }, null)).ok, true);
    let settled = false;
    void wait.installSettled(id).then(() => { settled = true; });
    await nextTurn();
    assert.equal(settled, !waits);
  });
}

/** The real exit handler and teardown, around one pending install. */
function installExit(spawnAgentCore) {
  const wait = loadTs('src/main/installWait.ts');
  const pendingInstallRelaunch = new Map([['p', { opts: { id: 'p', command: 'claude' }, owner: null, rung: 'npm' }]]);
  const shared = {
    externalRestartQuitting: false, ptyToAgent: new Map(), lastPtyOfAgent: new Map(), liveWorkers: new Map(),
    worktreePaths: new Map(), worktreeOrigins: new Map(), ptyRunSessions: new Map(), failedLimitSwitchPtys: new Set(),
    pendingInstallRelaunch, settleInstall: wait.settleInstall
  };
  const teardownPty = lift('main/mainPty.ts', named('teardownPty'), { ...shared });
  const exit = lift('main/mainPty.ts', exitHandler, { ...shared, teardownPty, spawnAgentCore });
  wait.beginInstall('p');
  return { exit, teardownPty, waiting: wait.installSettled('p') };
}
/** The result if it has arrived; a test must fail, not hang, when nothing settles the wait. */
const settledNow = async (waiting) => Promise.race([waiting, nextTurn().then(() => 'still waiting')]);

test('a clean installer exit hands the relaunch result to whoever waits', async () => {
  const { exit, waiting } = installExit(async (opts) => ({ ok: true, kickoff: 'go', relaunched: opts.noAutoInstall }));
  exit('p', 0);
  assert.deepEqual(await settledNow(waiting), { ok: true, kickoff: 'go', relaunched: true });
});

test('a relaunch that throws releases the wait as a failure', async () => {
  const { exit, waiting } = installExit(async () => { throw new Error('spawn blew up'); });
  exit('p', 0);
  const result = await settledNow(waiting);
  assert.equal(result.ok, false);
  assert.match(result.error, /spawn blew up/);
});

for (const [how, close] of [['a failed installer exit', (r) => r.exit('p', 1)], ['closing the terminal', (r) => r.teardownPty('p')]]) {
  test(`${how} releases the wait as a failure`, async () => {
    const run = installExit(async () => assert.fail('nothing to relaunch'));
    close(run);
    const result = await settledNow(run.waiting);
    assert.equal(result.ok, false, String(result));
  });
}

test('automated text is not sent until the install has settled', async () => {
  const wait = loadTs('src/main/installWait.ts');
  const sent = [];
  const submitToPty = lift('renderer/src/hooks/useHive.ts', named('submitToPty'), {
    writeChains: new Map(), waitForTerminalReady: async () => {}, ptyPayload: (text) => text,
    window: { cth: { installSettled: wait.installSettled, submitPty: async (_id, text) => { sent.push(text); return { ok: false, error: 'stop here' }; } } }
  });
  wait.beginInstall('p');
  const first = submitToPty('p', 'start', 'claude');
  await nextTurn();
  assert.deepEqual(sent, []);
  wait.settleInstall('p', { ok: true });
  await assert.rejects(first, /stop here/);
  assert.deepEqual(sent, ['start']);

  wait.beginInstall('p');
  const second = submitToPty('p', 'again', 'claude');
  await nextTurn();
  wait.settleInstall('p', { ok: false, error: 'install terminal closed' });
  await assert.rejects(second, /install terminal closed/);
  assert.deepEqual(sent, ['start']);
});

test('only the person-input handler may bypass the installer refusal', () => {
  const root = path.join(__dirname, '..', 'src');
  const callers = fs.readdirSync(root, { recursive: true })
    .filter((f) => /\.tsx?$/.test(f) && fs.readFileSync(path.join(root, f), 'utf8').includes('.writeKeys('))
    .map((f) => f.split(path.sep).join('/')).sort();
  assert.deepEqual(callers, ['main/mainSpawn.ts', 'main/pty.ts']);
  const hook = fs.readFileSync(path.join(root, 'renderer/src/hooks/useHive.ts'), 'utf8');
  assert.ok(!hook.includes('writePty('), 'useHive types as Camp: submitPty only');
});
