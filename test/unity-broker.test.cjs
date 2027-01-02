'use strict';
// Stays real-process and real-disk integration: its 119 cases drive shell-script stand-in Unity runs, real process-group kills, real cp seeding and the real private-display helper, so the spawn, signal and file results they assert cannot be scripted.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');
const { useOverlayTools } = require('../test-support/unity-overlay-tools.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { releaseCompileFailDetail } = loadTs('src/main/mergePreflight.ts');
const { until } = require('../test-support/wait.cjs');

const {
  UnityBroker,
  buildUnityArgs,
  earlyoomJournalArgs,
  findOnPath,
  parseDisplayLine,
  pickDisplayServer,
  startPrivateDisplay,
  unityCommand,
  unityEnv,
  unityPromptText,
  bwrapArgv,
  audioMounts,
  checkExecuteMethod,
  clampTimeoutSec,
  filterUnityEnv,
  isInside,
  listUnityProcesses,
  projectBusyReason,
  clearStaleUnityLock,
  sharedLibraryReason,
  clearSandboxPidFiles,
  resolveProjectInWorkspace,
  unityEditorFor,
  unityUserDirs,
  unityLogProblem,
  readLogTail,
  playerPrefsDir,
  unityResultsBase,
  testRunProblem,
  UNITY_HELPER_REAP_SLACK_SEC
} = loadTs('src/main/unityBroker.ts');

function tmp(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }

function unityProject(dir, version = '6000.3.11f1') {
  fs.mkdirSync(path.join(dir, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'), `m_EditorVersion: ${version}\n`);
  return dir;
}

test('isInside accepts the folder itself and below it, never a sibling with a shared prefix', () => {
  assert.equal(isInside('/a/b', '/a/b'), true);
  assert.equal(isInside('/a/b/c', '/a/b'), true);
  assert.equal(isInside('/a/bc', '/a/b'), false);
  assert.equal(isInside('/a', '/a/b'), false);
});

test('a project inside cwd or an extra folder is accepted as its real path', (t) => {
  const ws = tmp('md-unity-ws-');
  const extra = tmp('md-unity-extra-');
  t.after(() => { fs.rmSync(ws, { recursive: true, force: true }); fs.rmSync(extra, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(ws, 'Game'));
  fs.mkdirSync(path.join(extra, 'Other'));
  assert.deepEqual(resolveProjectInWorkspace(path.join(ws, 'Game'), ws, []), { ok: true, value: path.join(ws, 'Game') });
  assert.deepEqual(resolveProjectInWorkspace('Game', ws, []), { ok: true, value: path.join(ws, 'Game') }, 'relative resolves against cwd');
  assert.deepEqual(resolveProjectInWorkspace(path.join(extra, 'Other'), ws, [extra]), { ok: true, value: path.join(extra, 'Other') });
});

test('a card clone under the agent scratch is accepted even when the registry cwd is stale; other paths stay refused', { skip: process.platform !== 'linux' }, async (t) => {
  const scratch = tmp('md-unity-scratch-');
  const stale = tmp('md-unity-stale-');
  const outside = tmp('md-unity-out-');
  t.after(() => { for (const d of [scratch, stale, outside]) fs.rmSync(d, { recursive: true, force: true }); });
  const h = harness(t, { cwd: stale, resultsRoot: () => scratch });
  const clone = unityProject(path.join(scratch, 'a1', 'ChillSeekers-clone'));
  const ok = await h.broker.handle('a1', h.request('clone.json', { project: clone }));
  assert.doesNotMatch(ok.result.reason ?? '', /outside this agent's workspace/);
  assert.equal(ok.result.ok, true);
  const bad = await h.broker.handle('a1', h.request('out.json', { project: unityProject(path.join(outside, 'Game')) }));
  assert.equal(bad.result.ok, false);
  assert.match(bad.result.reason, /outside this agent's workspace/);
  const otherAgent = unityProject(path.join(scratch, 'a2', 'Game'));
  assert.match((await h.broker.handle('a1', h.request('other.json', { project: otherAgent }))).result.reason, /outside this agent's workspace/);
});

test('a symlink out of the workspace, a ".." escape and a missing folder are refused', (t) => {
  const ws = tmp('md-unity-ws-');
  const outside = tmp('md-unity-out-');
  t.after(() => { fs.rmSync(ws, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  fs.symlinkSync(outside, path.join(ws, 'link'));
  const viaLink = resolveProjectInWorkspace(path.join(ws, 'link'), ws, []);
  assert.equal(viaLink.ok, false);
  assert.match(viaLink.reason, /outside this agent's workspace/);
  const dotdot = resolveProjectInWorkspace(path.join(ws, '..', path.basename(outside)), ws, []);
  assert.equal(dotdot.ok, false);
  assert.match(dotdot.reason, /outside/);
  assert.equal(resolveProjectInWorkspace('../' + path.basename(outside), ws, []).ok, false);
  assert.match(resolveProjectInWorkspace(path.join(ws, 'nope'), ws, []).reason, /does not exist/);
  assert.match(resolveProjectInWorkspace(undefined, ws, []).reason, /missing "project"/);
});

test('the editor comes from ProjectVersion.txt under the editor root', (t) => {
  const root = tmp('md-unity-hub-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const proj = unityProject(path.join(root, 'proj'));
  assert.match(unityEditorFor(proj, path.join(root, 'Editor')).reason, /Unity 6000\.3\.11f1 is not installed/);
  const bin = path.join(root, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '');
  assert.deepEqual(unityEditorFor(proj, path.join(root, 'Editor')), { ok: true, value: { version: '6000.3.11f1', editor: bin } });
  assert.match(unityEditorFor(root, path.join(root, 'Editor')).reason, /not a Unity project/);
  unityProject(path.join(root, 'evil'), '../../x');
  assert.equal(unityEditorFor(path.join(root, 'evil'), path.join(root, 'Editor')).ok, false);
});

test('executeMethod must be a dotted identifier', () => {
  assert.deepEqual(checkExecuteMethod('ProbeUI.Run'), { ok: true, value: 'ProbeUI.Run' });
  assert.deepEqual(checkExecuteMethod(undefined), { ok: true, value: undefined });
  for (const bad of ['1Bad', 'A.B;rm', 'A B', '', '-quit', 3]) assert.equal(checkExecuteMethod(bad).ok, false, String(bad));
});

test('args: allowlisted flags pass, -testResults is forced into the results folder', () => {
  const rd = '/hive/agents/a/unity-results/r1';
  assert.deepEqual(buildUnityArgs(undefined, rd), { ok: true, value: [] });
  assert.deepEqual(
    buildUnityArgs(['-runTests', '-testPlatform', 'EditMode', '-testFilter', 'Foo.Bar', '-testCategory', 'Fast',
      '-assemblyNames', 'Game.Tests', '-buildTarget', 'Linux64', '-quit'], rd).value,
    ['-runTests', '-testPlatform', 'EditMode', '-testFilter', 'Foo.Bar', '-testCategory', 'Fast',
      '-assemblyNames', 'Game.Tests', '-buildTarget', 'Linux64', '-quit']);
  assert.deepEqual(buildUnityArgs(['-testResults', '/etc/evil.xml'], rd).value, ['-testResults', path.join(rd, 'evil.xml')]);
  assert.deepEqual(buildUnityArgs(['-testResults', '../../x/../r.xml'], rd).value, ['-testResults', path.join(rd, 'r.xml')]);
  assert.deepEqual(buildUnityArgs(['-testResults', '-quit'], rd).value, ['-testResults', path.join(rd, 'test-results.xml'), '-quit']);
  assert.deepEqual(buildUnityArgs(['-testResults'], rd).value, ['-testResults', path.join(rd, 'test-results.xml')]);
});

test('args: anything off the allowlist, a missing value or a non-string rejects the request', () => {
  const rd = '/r';
  for (const bad of [
    ['-projectPath', '/x'], ['-logFile', '/tmp/x'], ['-executeMethod', 'A.B'], ['-batchmode'],
    ['-buildTarget'], ['-testFilter', '-quit'], ['-testPlatform', ''], ['-openfile', 'x'], ['--', 'x'], ['-quit', 3]
  ]) {
    const r = buildUnityArgs(bad, rd);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(typeof r.reason, 'string');
  }
  assert.equal(buildUnityArgs('-quit', rd).ok, false);
});

test('env: UPPER_CASE string pairs pass; loader, sandbox, Unity and harness keys are refused', () => {
  assert.deepEqual(filterUnityEnv(undefined), { ok: true, value: {} });
  assert.deepEqual(filterUnityEnv({ PROBE_MODE: 'hud', X1: '' }), { ok: true, value: { PROBE_MODE: 'hud', X1: '' } });
  for (const k of ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'PATH', 'HOME', 'DISPLAY', 'XAUTHORITY', 'UNITY_FOO', 'BWRAP_X', 'MD_UNITY_OUT']) {
    assert.match(filterUnityEnv({ [k]: 'x' }).reason, /not allowed/, k);
  }
  assert.equal(filterUnityEnv({ lower: 'x' }).ok, false);
  assert.equal(filterUnityEnv({ '1X': 'x' }).ok, false);
  assert.equal(filterUnityEnv({ N: 3 }).ok, false);
  assert.equal(filterUnityEnv(['A']).ok, false);
});

test('timeout defaults to 600 and is clamped to 1..3600', () => {
  assert.equal(clampTimeoutSec(undefined), 600);
  assert.equal(clampTimeoutSec('60'), 600);
  assert.equal(clampTimeoutSec(-5), 600);
  assert.equal(clampTimeoutSec(0), 600);
  assert.equal(clampTimeoutSec(Infinity), 600);
  assert.equal(clampTimeoutSec(120), 120);
  assert.equal(clampTimeoutSec(0.2), 1);
  assert.equal(clampTimeoutSec(99999), 3600);
});

/** A /proc whose process `pid` has open files that cannot be read (its fd entry is not a listable folder). */
function procWithUnreadableFds(t, pid) {
  const proc = tmp('md-unity-proc-nofd-');
  t.after(() => fs.rmSync(proc, { recursive: true, force: true }));
  fs.mkdirSync(path.join(proc, String(pid)));
  fs.writeFileSync(path.join(proc, String(pid), 'fd'), '');
  return proc;
}

function projectWithLock(t) {
  const proj = tmp('md-unity-lock-');
  t.after(() => fs.rmSync(proj, { recursive: true, force: true }));
  const lock = path.join(proj, 'Temp', 'UnityLockfile');
  fs.mkdirSync(path.dirname(lock));
  fs.writeFileSync(lock, '');
  return { proj, lock };
}

test('a leftover lock beside a Unity that cannot be identified and does not hold it is not busy, and is cleared', { skip: process.platform !== 'linux' }, (t) => {
  const { proj, lock } = projectWithLock(t);
  const unidentified = [{ pid: process.pid }]; // alive, its open files readable, the lock not among them
  assert.equal(projectBusyReason(proj, unidentified), null);
  assert.equal(clearStaleUnityLock(proj, unidentified), true);
  assert.equal(fs.existsSync(lock), false);
});

test('a lock a live process has open stays and refuses, whatever project the process names', { skip: process.platform !== 'linux' }, (t) => {
  const { proj, lock } = projectWithLock(t);
  const fd = fs.openSync(lock, 'r+');
  try {
    for (const procs of [[{ pid: process.pid }], [{ pid: process.pid, projectPath: '/other' }]]) {
      assert.match(projectBusyReason(proj, procs) ?? '', new RegExp(`pid ${process.pid}\\) holds .*UnityLockfile`));
      assert.equal(clearStaleUnityLock(proj, procs), false);
      assert.equal(fs.existsSync(lock), true);
    }
  } finally { fs.closeSync(fd); }
  assert.equal(projectBusyReason(proj, [{ pid: process.pid }]), null, 'released: only a leftover file now');
});

test('an editor with no absolute -projectPath is identified by its working directory', (t) => {
  const proc = tmp('md-unity-proc-cwd-');
  const home = tmp('md-unity-cwd-');
  t.after(() => { for (const d of [proc, home]) fs.rmSync(d, { recursive: true, force: true }); });
  const game = unityProject(path.join(home, 'Game'));
  const fake = (pid, cwd, argv) => {
    fs.mkdirSync(path.join(proc, String(pid)));
    fs.writeFileSync(path.join(proc, String(pid), 'comm'), 'Unity\n');
    fs.writeFileSync(path.join(proc, String(pid), 'cmdline'), argv.join('\0') + '\0');
    if (cwd) fs.symlinkSync(cwd, path.join(proc, String(pid), 'cwd'));
  };
  fake(50, game, ['/opt/Unity']);
  fake(51, game, ['/opt/Unity', '-projectPath', './Game']);
  fake(52, home, ['/opt/Unity', '-projectPath', './Game']);
  fake(53, home, ['/opt/Unity']);
  fake(54, null, ['/opt/Unity']);
  const seen = new Map(listUnityProcesses(proc).map((p) => [p.pid, p.projectPath]));
  assert.equal(seen.get(50), game, 'no -projectPath: the project it runs in');
  assert.equal(seen.get(51), game, 'a relative path, after Unity moved into the project');
  assert.equal(seen.get(52), game, 'a relative path, before it moved');
  assert.equal(seen.has(53) && seen.get(53) === undefined, true, 'a folder that is not a project names none');
  assert.equal(seen.has(54) && seen.get(54) === undefined, true, 'an unreadable working directory names none');
});

test('a running Unity on the project makes it busy; a lock file does only while its holder is live or cannot be ruled out', (t) => {
  const proc = tmp('md-unity-proc-');
  const proj = tmp('md-unity-proj-');
  t.after(() => { fs.rmSync(proc, { recursive: true, force: true }); fs.rmSync(proj, { recursive: true, force: true }); });
  const fake = (pid, comm, argv) => {
    fs.mkdirSync(path.join(proc, String(pid)));
    fs.writeFileSync(path.join(proc, String(pid), 'comm'), comm + '\n');
    fs.writeFileSync(path.join(proc, String(pid), 'cmdline'), argv.join('\0') + '\0');
  };
  fake(10, 'Unity', ['/opt/Unity', '-batchmode', '-projectPath', proj]);
  fake(11, 'bwrap', ['bwrap', '--', '/opt/Unity', '-projectPath', '/other']);
  fake(13, 'unityhub-unity-', ['/opt/unityhub-unity-editor-6000.3.11f1', '-projectpath', '/hubproj']);
  const procs = listUnityProcesses(proc);
  assert.deepEqual(procs, [{ pid: 10, projectPath: proj }, { pid: 13, projectPath: '/hubproj' }], 'Hub-launched editors count too');
  assert.match(projectBusyReason(proj, procs), /pid 10/);
  assert.equal(projectBusyReason('/elsewhere', procs), null);
  fs.mkdirSync(path.join(proj, 'Temp'));
  fs.writeFileSync(path.join(proj, 'Temp', 'UnityLockfile'), '');
  const other = [{ pid: 12, projectPath: '/other' }];
  assert.equal(projectBusyReason(proj, other), null, 'a stale lock beside an unrelated, identified Unity is not busy');
  assert.match(projectBusyReason(proj, [{ pid: 14 }], procWithUnreadableFds(t, 14)), /UnityLockfile exists.*pid 14/, 'an unidentified Unity whose open files cannot be read might hold it');
  assert.equal(projectBusyReason(proj, []), null, 'a stale lock with no Unity alive is not busy');
  assert.match(projectBusyReason(proj, procs), /pid 10.*UnityLockfile|UnityLockfile.*pid 10/, 'the refusal names the holder pid and the lock');
  assert.equal(fs.existsSync(path.join(proj, 'Temp', 'UnityLockfile')), true, 'projectBusyReason never deletes the lock file');
});

test('clearStaleUnityLock removes a lock no Unity on that project holds, and leaves a live one', (t) => {
  const proj = tmp('md-unity-stale-');
  t.after(() => fs.rmSync(proj, { recursive: true, force: true }));
  const lock = path.join(proj, 'Temp', 'UnityLockfile');
  fs.mkdirSync(path.join(proj, 'Temp'));
  fs.writeFileSync(lock, '');
  assert.equal(clearStaleUnityLock(proj, [{ pid: 12, projectPath: '/chillseekers' }]), true);
  assert.equal(fs.existsSync(lock), false, 'only an editor on another project was running');
  fs.writeFileSync(lock, '');
  assert.equal(clearStaleUnityLock(proj, [{ pid: 10, projectPath: proj }]), false);
  assert.equal(fs.existsSync(lock), true, 'a live Unity on the project keeps its lock');
  assert.equal(clearStaleUnityLock(proj, [{ pid: 11 }], procWithUnreadableFds(t, 11)), false);
  assert.equal(fs.existsSync(lock), true, 'a live Unity whose project and open files are unknown may hold the lock, so it stays');
  assert.equal(clearStaleUnityLock(path.join(proj, 'nope'), []), false, 'no lock, nothing cleared');
});

test('bwrap argv binds only the project, results and Unity user dirs writable', () => {
  const argv = bwrapArgv({
    project: '/p', resultsDir: '/r', userDirs: unityUserDirs('/home/u', true),
    gpuNodes: ['/dev/dri', '/dev/nvidia0'], x11Socket: '/tmp/.X11-unix/X7', unshareNet: true, hiddenDirs: [], command: ['/U', '-batchmode']
  });
  const binds = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--bind') binds.push(argv[i + 1]);
  assert.deepEqual(binds, ['/tmp/.X11-unix/X7', '/p', '/r', '/home/u/.config/unity3d', '/home/u/.local/share/unity3d', '/home/u/.cache/unity3d', '/home/u/.cache/Unity']);
  assert.deepEqual(argv.slice(0, 4), ['--ro-bind', '/', '/', '--dev']);
  assert.ok(!argv.includes('--die-with-parent'), 'a run outlives a Camp restart; the next broker adopts it (card 2417)');
  assert.ok(argv.includes('--unshare-net'));
  assert.ok(!argv.includes('/tmp/.X11-unix'), 'never the whole socket directory');
  assert.deepEqual(argv.slice(argv.indexOf('--') + 1), ['/U', '-batchmode']);
  assert.equal(unityUserDirs('/home/u', false)[2], '/home/u/.cache');
});

test('a Unity run keeps its private display: its jail never drops DISPLAY, and its env names that display', () => {
  const argv = bwrapArgv({
    project: '/p', resultsDir: '/r', userDirs: unityUserDirs('/home/u', true),
    gpuNodes: [], x11Socket: '/tmp/.X11-unix/X42', unshareNet: true, hiddenDirs: [], command: ['/U']
  });
  const options = argv.slice(0, argv.indexOf('--'));
  assert.ok(!options.some((x, i) => x === '--unsetenv' && options[i + 1] === 'DISPLAY'), 'the broker jail does not drop DISPLAY');
  assert.equal(unityEnv({ DISPLAY: ':0' }, {}, 42, '/out').DISPLAY, ':42', 'an inherited display is replaced by the run\'s own');
});

test('the package cache ~/.cache/Unity is writable in the sandbox, not the whole ~/.cache', () => {
  const argv = bwrapArgv({
    project: '/p', resultsDir: '/r', userDirs: unityUserDirs('/home/u', true),
    gpuNodes: [], x11Socket: null, unshareNet: true, hiddenDirs: [], command: ['/U']
  });
  const i = argv.indexOf('/home/u/.cache/Unity');
  assert.deepEqual(argv.slice(i - 1, i + 2), ['--bind', '/home/u/.cache/Unity', '/home/u/.cache/Unity']);
  assert.deepEqual(unityUserDirs('/home/u', true).filter((d) => d === '/home/u/.cache'), []);
  assert.ok(argv.includes('--unshare-net'), 'the network namespace stays closed');
});

const LOG_FIXTURES = path.join(__dirname, 'fixtures', 'unity-logs');
const fixtureLog = (name) => fs.readFileSync(path.join(LOG_FIXTURES, name), 'utf8');

test('unityLogProblem: the EROFS package cache log names the cache path and is an environment failure', () => {
  const p = unityLogProblem(fixtureLog('erofs-2026-12-02.log'));
  assert.equal(p.environment, true);
  assert.match(p.reason, /^package cache not writable: \/home\/user\/\.cache\/Unity\/upm\/db; packages cannot resolve in the sandbox/);
  assert.ok(!p.reason.includes('\n'), 'one line');
});

test('unityLogProblem: a package resolve that hits EROFS on a cache outside ~/.cache/Unity is still the environment cache cause', () => {
  const p = unityLogProblem('Failed to resolve packages: EROFS ... access /data/upm/db', 1);
  assert.equal(p.environment, true);
  assert.match(p.reason, /^package cache not writable: \/data\/upm\/db; packages cannot resolve in the sandbox$/);
});

test('unityLogProblem: the packages.unity.com ENOTFOUND log names the registry and is an environment failure', () => {
  const p = unityLogProblem(fixtureLog('enotfound-2026-12-02.log'));
  assert.equal(p.environment, true);
  assert.match(p.reason, /^package registry unreachable: cannot connect to packages\.unity\.com \(ENOTFOUND\)/);
});

test('unityLogProblem: compile errors name the first three file:line errors and are not environment failures', () => {
  const p = unityLogProblem(fixtureLog('cs-2026-12-02.log'));
  assert.equal(p.environment, false);
  assert.match(p.reason, /^compile errors: 9 total; first: Assets\/_Project\/Editor\/LavaRemainingPlayCameraCapture\.cs:172 error CS0103: The name 'Gait'/);
  assert.equal(p.reason.split('; ').length >= 3, true);
});

test('unityLogProblem: benign sandbox noise and clean logs are not a cause', () => {
  assert.equal(unityLogProblem('GetLocalIP: Error during connect: Network is unreachable\nmain menu loaded\n'), null);
  assert.equal(unityLogProblem(''), null);
});

const EXIT_ONE_TAIL = '[ExitDontLaunchBugReporter] Exiting without the bug reporter. Application will exit with return code 1\n';

test('unityLogProblem: an EROFS on a path outside the Unity package cache is not a sandbox cause', () => {
  assert.equal(unityLogProblem(`Failed to resolve packages: EROFS: read-only file system, access '/tmp/x'\n${EXIT_ONE_TAIL}`, 1), null);
});

test('unityLogProblem: the Cache is unavailable line is a package cache failure wherever the cache is', () => {
  const p = unityLogProblem(`Failed to resolve packages: Cache is unavailable: cannot write to cache directory [/var/cache/upm]\n${EXIT_ONE_TAIL}`, 1);
  assert.equal(p.environment, true);
  assert.match(p.reason, /^package cache not writable: \/var\/cache\/upm;/);
});

test('unityLogProblem: a Cannot connect line outside package resolution is not a sandbox cause', () => {
  assert.equal(unityLogProblem(`Connecting: Cannot connect to 'localhost:5432' (error code: ECONNREFUSED)\n${EXIT_ONE_TAIL}`, 1), null);
});

test('unityLogProblem: a non-fatal package Cannot connect line does not hide the compile errors', () => {
  const log = `  com.unity.ide.rider: Cannot connect to 'packages.unity.com' (error code: ENOTFOUND)\n${fixtureLog('cs-2026-12-02.log')}`;
  const p = unityLogProblem(log, 1);
  assert.equal(p.environment, false);
  assert.match(p.reason, /^compile errors: 9 total; first: Assets\/_Project\/Editor\/LavaRemainingPlayCameraCapture\.cs:172 error CS0103/);
});

test('unityLogProblem: a run whose tests failed (exit 2) is not classified from a stale early cause', () => {
  assert.equal(unityLogProblem(fixtureLog('erofs-2026-12-02.log'), 2), null);
  assert.equal(unityLogProblem(fixtureLog('enotfound-2026-12-02.log'), 2), null);
});

test('unityLogProblem: no valid licence is a licence failure, not an environment failure', () => {
  const p = unityLogProblem(`No valid Unity Editor license found for this machine\n${EXIT_ONE_TAIL}`, 1);
  assert.equal(p.environment, false);
  assert.match(p.reason, /^licence failure: /);
});

test('readLogTail: a log longer than the tail keeps only whole lines, so a cut line cannot match', (t) => {
  const dir = tmp('md-unity-tail-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, 'unity.log');
  fs.writeFileSync(f, 'Failed to resolve packages: Cache is unavailable: cannot write to cache directory [/x]\n' + 'x'.repeat(9).concat('\n').repeat(120000));
  const tail = readLogTail(f);
  const lines = tail.split('\n').slice(0, -1);
  assert.ok(lines.length > 0);
  assert.ok(lines.every((l) => l === 'x'.repeat(9)), 'every kept line is whole');
});

test('readLogTail: a cause that falls before the tail is not reported, so the result is null', (t) => {
  const dir = tmp('md-unity-tail-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, 'unity.log');
  fs.writeFileSync(f, `Failed to resolve packages: Cache is unavailable: cannot write to cache directory [/x]\n${'pad line\n'.repeat(80000)}${EXIT_ONE_TAIL}`);
  assert.equal(unityLogProblem(readLogTail(f), 1), null);
});

test('readLogTail: a missing log reads as empty, so no cause is named', () => {
  assert.equal(readLogTail(path.join(os.tmpdir(), 'md-no-such-unity-log.log')), '');
});

test('an environment failure tells the agent not to resubmit; a compile failure does not', { skip: process.platform !== 'linux' }, async (t) => {
  const env = harness(t, { unityScript: `#!/bin/sh\ncat ${path.join(LOG_FIXTURES, 'erofs-2026-12-02.log')} > "$6"\nexit 1\n` });
  await runTests(env, 'z7', ['-quit']);
  const envNote = env.notes.find((n) => /unity\] z7|z7/.test(n.subject) || /z7/.test(n.body));
  assert.ok(envNote, 'the agent is notified');
  assert.match(envNote.body, /Sandbox environment failure, not a problem in your code: report it to the Boss; do not resubmit/);

  const code = harness(t, { unityScript: `#!/bin/sh\ncat ${path.join(LOG_FIXTURES, 'cs-2026-12-02.log')} > "$6"\nexit 1\n` });
  await runTests(code, 'z8', ['-quit']);
  const codeNote = code.notes.find((n) => /z8/.test(n.subject) || /z8/.test(n.body));
  assert.ok(codeNote, 'the agent is notified');
  assert.doesNotMatch(codeNote.body, /Sandbox environment failure/);
});

test('a run whose log shows the EROFS cache failure reports that cause, marked environment', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: `#!/bin/sh\ncat ${path.join(LOG_FIXTURES, 'erofs-2026-12-02.log')} > "$6"\nexit 1\n` });
  const r = await runTests(h, 'z6', ['-quit']);
  assert.equal(r.ok, false);
  assert.match(r.reason, /^package cache not writable/);
  assert.equal(r.environment, true);
});

test('bwrap argv covers the sound-server sockets so Unity plays no audio', () => {
  const argv = bwrapArgv({
    project: '/p', resultsDir: '/r', userDirs: [], gpuNodes: [], x11Socket: null, unshareNet: true,
    audioSockets: ['/run/user/1000/pipewire-0'], audioDirs: ['/run/user/1000/pulse'], hiddenDirs: [], command: ['/U']
  });
  const i = argv.indexOf('/run/user/1000/pipewire-0');
  assert.deepEqual(argv.slice(i - 2, i + 1), ['--ro-bind', '/dev/null', '/run/user/1000/pipewire-0']);
  const j = argv.indexOf('/run/user/1000/pulse');
  assert.equal(argv[j - 1], '--tmpfs');
  assert.deepEqual(audioMounts(undefined), { audioSockets: [], audioDirs: [] });
  const env = unityEnv({ PULSE_SERVER: 'unix:/run/user/1000/pulse/native' }, {}, 7, '/out');
  assert.equal(env.PULSE_SERVER, 'unix:/nonexistent');
  assert.equal(env.PIPEWIRE_REMOTE, '/nonexistent');
});

// End-to-end through handle() with a stand-in bwrap (runs the command after `--`) and a
// stand-in Unity, so the queue, results, archive, inbox and log paths run for real.
function harness(t, { unity = true, unityScript, displayError, resultsRoot, journal, assets, cwd, packageCacheSource, maxConcurrent } = {}) {
  const displays = { started: 0, stopped: 0 };
  const watched = [];
  const reapAts = [];
  const home = tmp('md-unity-e2e-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (assets) useOverlayTools(t, home);
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const proj = unityProject(path.join(ws, 'Game'));
  const queue = path.join(hive, 'agents', 'a1', 'unity-requests');
  fs.mkdirSync(queue, { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, unityScript ?? '#!/bin/sh\necho "fake unity $* DISPLAY=$DISPLAY XAUTHORITY=$XAUTHORITY" > "$6"\necho png > "$MD_UNITY_OUT/shot.png"\nexit 0\n', { mode: 0o755 });
  const notes = [];
  const logs = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: (id) => (id === 'a1' ? { unity, cwd: cwd ?? ws, extraDirs: [] } : null),
    notify: (id, subject, body) => notes.push({ id, subject, body }),
    log: (e) => logs.push(e),
    editorRoot: () => path.join(home, 'Editor'),
    resultsRoot: resultsRoot && (() => resultsRoot(home)),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    ...(assets ? { gitignoredAssets: () => assets } : {}),
    ...(maxConcurrent ? { maxConcurrent } : {}),
    ...(packageCacheSource ? { packageCacheSource: () => packageCacheSource } : {}),
    ...(journal ? { earlyoomJournal: journal } : {}),
    // The pid OOM_LINE names, as the run's own Unity.
    unityPids: () => [88123],
    startDisplay: async () => {
      if (displayError) return { error: displayError };
      displays.started++;
      return { display: 42, socket: '/nonexistent/X42', stop: async () => { displays.stopped++; }, watch: (pgid, reapAtMs) => { watched.push(pgid); reapAts.push(reapAtMs); } };
    }
  }));
  const request = (name, body) => {
    const f = path.join(queue, name);
    fs.writeFileSync(f, JSON.stringify(body));
    return f;
  };
  return { home, hive, ws, proj, queue, broker, notes, logs, request, displays, watched, reapAts };
}

/** A main checkout with `total` art files, each listed by itself; `project` holds all but the first `missing`. */
function halfFilledArt(t, project, total, missing) {
  const main = tmp('md-unity-half-');
  t.after(() => fs.rmSync(main, { recursive: true, force: true }));
  for (const root of [main, project]) fs.mkdirSync(path.join(root, 'Assets/Art'), { recursive: true });
  for (let i = 0; i < total; i++) {
    fs.writeFileSync(path.join(main, 'Assets/Art', `a${i}.png`), '');
    if (i >= missing) fs.writeFileSync(path.join(project, 'Assets/Art', `a${i}.png`), '');
  }
  return { source: main, folders: Array.from({ length: total }, (_, i) => `Assets/Art/a${i}.png`) };
}

const resultOf = (h, id) => JSON.parse(fs.readFileSync(path.join(h.hive, 'agents', 'a1', 'unity-results', id, 'result.json'), 'utf8'));

for (const [name, maxConcurrent] of [['with a free slot', undefined], ['while every slot is taken', () => 0]]) {
  test(`a half-filled checkout is refused ${name}, with no run started`, { skip: process.platform !== 'linux' }, async (t) => {
    const assets = { source: '', folders: [] };
    const h = harness(t, { assets, maxConcurrent });
    Object.assign(assets, halfFilledArt(t, h.proj, 3001, 3000));
    const out = await h.broker.handle('a1', h.request('half.json', { project: h.proj, args: ['-quit'] }));
    assert.equal(out.status, 'done', JSON.stringify(out));
    assert.match(resultOf(h, 'half').reason, /lacks 3000 gitignored art files/);
    assert.equal(h.logs.some((e) => e.kind === 'unity-run-start'), false);
    assert.equal(h.displays.started, 0);
  });
}

test('a queued request is checked again at launch when its checkout lost files meanwhile', { skip: process.platform !== 'linux' }, async (t) => {
  const assets = { source: '', folders: [] };
  let slots = 0;
  const h = harness(t, { assets, maxConcurrent: () => slots });
  Object.assign(assets, halfFilledArt(t, h.proj, 3001, 2));
  const f = h.request('later.json', { project: h.proj, args: ['-quit'] });
  assert.equal((await h.broker.handle('a1', f)).status, 'deferred');
  for (let i = 0; i < 3001; i++) fs.rmSync(path.join(h.proj, 'Assets/Art', `a${i}.png`), { force: true });
  fs.writeFileSync(path.join(h.proj, 'Assets/Art/a3000.png'), '');
  slots = 2;
  assert.equal((await h.broker.handle('a1', f)).status, 'done');
  assert.match(resultOf(h, 'later').reason, /lacks 3000 gitignored art files/);
});

test('a Unity run cannot read the home folders the agent jail hides', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t);
  const ssh = path.join(h.home, 'userhome', '.ssh');
  fs.mkdirSync(ssh, { recursive: true });
  const seen = path.join(h.home, 'argv.txt');
  fs.writeFileSync(path.join(h.home, 'bwrap'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  assert.equal((await h.broker.handle('a1', h.request('keys.json', { project: h.proj, args: ['-quit'] }))).status, 'done');
  const argv = fs.readFileSync(seen, 'utf8').split('\n');
  const at = argv.indexOf(fs.realpathSync(ssh));
  assert.equal(argv[at - 1], '--tmpfs');
  assert.ok(at > argv.slice(0, argv.indexOf('--')).lastIndexOf('--bind'), 'no later bind shows it again');
});

test('a few missing files are still mounted and run', { skip: process.platform !== 'linux' }, async (t) => {
  const assets = { source: '', folders: [] };
  const h = harness(t, { assets });
  Object.assign(assets, halfFilledArt(t, h.proj, 5, 3));
  await h.broker.handle('a1', h.request('few.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(resultOf(h, 'few').ok, true, resultOf(h, 'few').reason);
});

test('a refiled request of the same name is measured again while queued', { skip: process.platform !== 'linux' }, async (t) => {
  const assets = { source: '', folders: [] };
  const h = harness(t, { assets, maxConcurrent: () => 0 });
  Object.assign(assets, halfFilledArt(t, h.proj, 3001, 2));
  const f = h.request('again.json', { project: h.proj, args: ['-quit'] });
  assert.equal((await h.broker.handle('a1', f)).status, 'deferred');
  fs.rmSync(f);
  for (let i = 0; i < 3000; i++) fs.rmSync(path.join(h.proj, 'Assets/Art', `a${i}.png`), { force: true });
  const out = await h.broker.handle('a1', h.request('again.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done', JSON.stringify(out));
  assert.match(resultOf(h, 'again').reason, /lacks 3000 gitignored art files/);
});

/** A git main checkout whose art folder and its .meta are both ignored, so no tracked file shows it is missing. */
function ignoredArtMain(t) {
  const main = tmp('md-unity-ignored-main-');
  t.after(() => fs.rmSync(main, { recursive: true, force: true }));
  execFileSync('git', ['-C', main, 'init', '-q']);
  fs.writeFileSync(path.join(main, '.gitignore'), 'Assets/Art/\nAssets/Art.meta\n');
  fs.mkdirSync(path.join(main, 'Assets/Art'), { recursive: true });
  fs.writeFileSync(path.join(main, 'Assets/Art/a.png'), 'a');
  fs.writeFileSync(path.join(main, 'Assets/Art.meta'), 'guid: art');
  return main;
}
/** A fake Unity that fails unless the folder is there when it starts. */
const needsArt = (project) => `#!/bin/sh\ntest -f '${project}/Assets/Art/a.png' && test -f '${project}/Assets/Art.meta' || exit 7\necho ok > "$6"\nexit 0\n`;

test('a run has the ignored folder of its main checkout before Unity starts', { skip: process.platform !== 'linux' }, async (t) => {
  const main = ignoredArtMain(t);
  const assets = { source: main, folders: [] };
  const h = harness(t, { assets });
  const bin = path.join(h.home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.writeFileSync(bin, needsArt(h.proj), { mode: 0o755 });
  const out = await h.broker.handle('a1', h.request('art.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done', JSON.stringify(out));
  assert.equal(resultOf(h, 'art').ok, true, resultOf(h, 'art').reason);
  assert.equal(fs.readFileSync(path.join(main, 'Assets/Art/a.png'), 'utf8'), 'a');
});

test('a preflight run has the ignored folder of its main checkout before Unity starts', { skip: process.platform !== 'linux' }, async (t) => {
  const main = ignoredArtMain(t);
  const h = multiCloneHarness(t, { gitignoredAssets: () => ({ source: main, folders: [] }) });
  const clone = unityProject(path.join(h.ws, 'Clone1'));
  fs.writeFileSync(path.join(h.home, 'Editor', '6000.3.11f1', 'Editor', 'Unity'), needsArt(clone), { mode: 0o755 });
  const out = await h.broker.handlePreflight(h.preflightRequest('pf1.json', { project: clone, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, true, out.result.reason);
});

/** A fake Unity that records that it started. */
const marksStart = (marker) => `#!/bin/sh\necho x >> '${marker}'\nexit 0\n`;
const COPY_REFUSED = /^refused: could not copy the gitignored asset .*so the run would be missing it .*a\.png/s;
const unreadableArtMain = (t) => {
  const main = ignoredArtMain(t);
  fs.chmodSync(path.join(main, 'Assets/Art/a.png'), 0o000);
  return main;
};
const copyFailureSkip = { skip: process.platform !== 'linux' || process.getuid?.() === 0 };

test('a run whose ignored folder cannot be copied is refused before Unity starts', copyFailureSkip, async (t) => {
  const assets = { source: unreadableArtMain(t), folders: [] };
  const h = harness(t, { assets });
  const started = path.join(h.home, 'unity-started');
  fs.writeFileSync(path.join(h.home, 'Editor', '6000.3.11f1', 'Editor', 'Unity'), marksStart(started), { mode: 0o755 });
  const out = await h.broker.handle('a1', h.request('art.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done', JSON.stringify(out));
  assert.equal(resultOf(h, 'art').ok, false);
  assert.match(resultOf(h, 'art').reason, COPY_REFUSED);
  assert.equal(fs.existsSync(started), false);
});

test('a preflight run whose ignored folder cannot be copied is refused before Unity starts', copyFailureSkip, async (t) => {
  const main = unreadableArtMain(t);
  const h = multiCloneHarness(t, { gitignoredAssets: () => ({ source: main, folders: [] }) });
  const clone = unityProject(path.join(h.ws, 'Clone1'));
  const started = path.join(h.home, 'unity-started');
  fs.writeFileSync(path.join(h.home, 'Editor', '6000.3.11f1', 'Editor', 'Unity'), marksStart(started), { mode: 0o755 });
  const out = await h.broker.handlePreflight(h.preflightRequest('pf1.json', { project: clone, args: ['-quit'] }));
  assert.equal(out.result.ok, false);
  assert.match(out.result.reason, COPY_REFUSED);
  assert.equal(out.result.environment, true);
  assert.equal(fs.existsSync(started), false);
});

test('a preflight run on a half-filled checkout is refused with the same reason', { skip: process.platform !== 'linux' }, async (t) => {
  const assets = { source: '', folders: [] };
  const h = multiCloneHarness(t, { gitignoredAssets: () => assets });
  const clone = unityProject(path.join(h.ws, 'Clone1'));
  Object.assign(assets, halfFilledArt(t, clone, 3001, 3000));
  const out = await h.broker.handlePreflight(h.preflightRequest('pf1.json', { project: clone, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  assert.match(out.result.reason, /lacks 3000 gitignored art files/);
});

test('a queued preflight run on a half-filled checkout is refused, takes no slot and is not the branch\'s failure', { skip: process.platform !== 'linux' }, async (t) => {
  const assets = { source: '', folders: [] };
  const h = multiCloneHarness(t, { gitignoredAssets: () => assets, maxConcurrent: () => 0 });
  const clone = unityProject(path.join(h.ws, 'Clone1'));
  Object.assign(assets, halfFilledArt(t, clone, 3001, 3000));
  const request = h.preflightRequest('pf-queued.json', { project: clone, args: ['-quit'] });
  const out = await h.broker.handlePreflight(request);
  assert.equal(out.status, 'done', JSON.stringify(out));
  assert.match(out.result.reason, /lacks 3000 gitignored art files/);
  assert.match(out.result.reason, /Copy the missing files from the main checkout/);
  assert.match(releaseCompileFailDetail(out.result.reason, ''), /^release-compile setup error \(not a compile failure\): /);
  assert.equal(h.logs.some((e) => e.kind === 'unity-run-start'), false);
  assert.equal(fs.existsSync(request), false, 'the request must not stay queued');
});

test('a valid request runs, lists its outputs, archives to .done and tells the agent', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t);
  const f = h.request('r1.json', { project: h.proj, executeMethod: 'ProbeUI.Run', args: ['-quit'], env: { PROBE: '1' } });
  const out = await h.broker.handle('a1', f);
  assert.equal(out.status, 'done');
  const resDir = path.join(h.hive, 'agents', 'a1', 'unity-results', 'r1');
  const result = JSON.parse(fs.readFileSync(path.join(resDir, 'result.json'), 'utf8'));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.outputs, ['shot.png']);
  assert.equal(result.logPath, path.join(resDir, 'unity.log'));
  const log = fs.readFileSync(result.logPath, 'utf8');
  assert.match(log, new RegExp(`-batchmode -force-vulkan -projectPath ${h.proj} -logFile .*-executeMethod ProbeUI.Run -quit`));
  assert.match(log, /DISPLAY=:42 XAUTHORITY=$/m, 'Unity sees only the private display, no X cookie');
  assert.deepEqual(h.displays, { started: 1, stopped: 1 });
  assert.equal(fs.existsSync(path.join(h.queue, '.done', 'r1.json')), true);
  assert.equal(h.notes.length, 1);
  assert.equal(h.notes[0].id, 'a1');
  assert.match(h.notes[0].body, /result\.json/);
  assert.deepEqual(h.logs.map((e) => e.kind), ['unity-run-start', 'unity-run']);
});

test('a run tells its display helper when to reap it without a Camp: owner start + the overall limit + the slack (card 2481)', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: '#!/bin/sh\ncut -d" " -f5 /proc/$$/stat > "$6"\nexit 0\n' });
  const out = await h.broker.handle('a1', h.request('reap.json', { project: h.proj, args: ['-quit'], timeoutSec: 120 }));
  assert.equal(out.status, 'done');
  const owner = JSON.parse(fs.readFileSync(path.join(h.hive, 'agents', 'a1', 'unity-results', 'reap', 'owner.json'), 'utf8'));
  assert.equal(owner.timeoutSec, 120);
  const { UNITY_RUN_LIMIT_MINUTES_DEFAULT } = loadTs('src/main/unityImport.ts');
  assert.deepEqual(h.reapAts, [owner.startedMs + UNITY_RUN_LIMIT_MINUTES_DEFAULT * 60 * 1000 + UNITY_HELPER_REAP_SLACK_SEC * 1000],
    'the helper reaps only after an adopting Camp would have timed the run out itself, which for a run still importing is the overall limit');
});

test('a run names its process group to its display and records its start, timeout and project in owner.json (card 2417)', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: '#!/bin/sh\ncut -d" " -f5 /proc/$$/stat > "$6"\nexit 0\n' });
  const before = Date.now();
  const out = await h.broker.handle('a1', h.request('own.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  const resDir = path.join(h.hive, 'agents', 'a1', 'unity-results', 'own');
  const pgid = Number(fs.readFileSync(path.join(resDir, 'unity.log'), 'utf8').trim());
  assert.deepEqual(h.watched, [pgid], 'the display helper keeps the display while this group lives');
  const owner = JSON.parse(fs.readFileSync(path.join(resDir, 'owner.json'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.ok(owner.startedMs >= before && owner.startedMs <= Date.now(), JSON.stringify(owner));
  assert.equal(owner.timeoutSec, 600);
  assert.equal(owner.project, fs.realpathSync(h.proj));
});

test('a run with hundreds of frames sends a short notice; result.json keeps every output (card 2395)', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: '#!/bin/sh\nmkdir -p "$MD_UNITY_OUT/frames"\ni=0\nwhile [ $i -lt 300 ]; do echo png > "$MD_UNITY_OUT/frames/f$i.png"; i=$((i+1)); done\necho png > "$MD_UNITY_OUT/shot.png"\nexit 0\n' });
  const out = await h.broker.handle('a1', h.request('many.json', { project: h.proj, executeMethod: 'ProbeUI.Run', args: ['-quit'] }));
  assert.equal(out.status, 'done');
  const result = JSON.parse(fs.readFileSync(out.resultPath, 'utf8'));
  assert.equal(result.outputs.length, 301);
  assert.equal(h.notes.length, 1);
  const body = h.notes[0].body;
  assert.match(body, /frames\/ \(300 files\)/);
  assert.match(body, /shot\.png/);
  assert.ok(body.length < 1500, `notice body is ${body.length} chars`);
});

test('Burst and ILPP pid files are cleared before a run and the run leaves none behind', { skip: process.platform !== 'linux' }, async (t) => {
  // Stand-in for Burst SIGKILLing the stored pid: a pid file present at start is fatal.
  const h = harness(t, { unityScript: '#!/bin/sh\n[ -e "$4/Library/burst.pid" ] && exit 137\n[ -e "$4/Library/ilpp.pid" ] && exit 137\nmkdir -p "$4/Library"\necho 305 > "$4/Library/burst.pid"\necho 335 > "$4/Library/ilpp.pid"\nexit 0\n' });
  fs.mkdirSync(path.join(h.proj, 'Library'), { recursive: true });
  fs.writeFileSync(path.join(h.proj, 'Library', 'burst.pid'), '304');
  fs.writeFileSync(path.join(h.proj, 'Library', 'ilpp.pid'), '334');
  for (const id of ['p1', 'p2']) {
    const out = await h.broker.handle('a1', h.request(`${id}.json`, { project: h.proj, args: ['-quit'] }));
    assert.equal(out.status, 'done');
    const result = JSON.parse(fs.readFileSync(path.join(h.hive, 'agents', 'a1', 'unity-results', id, 'result.json'), 'utf8'));
    assert.equal(result.exitCode, 0, `${id}: ${JSON.stringify(result)}`);
    assert.equal(fs.existsSync(path.join(h.proj, 'Library', 'burst.pid')), false, `${id} left burst.pid`);
    assert.equal(fs.existsSync(path.join(h.proj, 'Library', 'ilpp.pid')), false, `${id} left ilpp.pid`);
  }
  assert.deepEqual(clearSandboxPidFiles(h.proj), [], 'nothing left to clear');
});

test('a rejected request gets a result with a plain reason and lands in .failed', async (t) => {
  const h = harness(t);
  const f = h.request('bad.json', { project: h.proj, args: ['-projectPath', '/etc'] });
  const out = await h.broker.handle('a1', f);
  assert.equal(out.result.ok, false);
  assert.match(out.result.reason, /argument "-projectPath" is not allowed/);
  assert.equal(fs.existsSync(path.join(h.queue, '.failed', 'bad.json')), true);
  assert.equal(h.notes.length, 1);
  const outside = h.request('out.json', { project: os.tmpdir() });
  assert.match((await h.broker.handle('a1', outside)).result.reason, /outside this agent's workspace/);
});

test('a Library hardlinked to another tree (cp -al) is refused before Unity starts', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: '#!/bin/sh\ntouch "$4/unity-ran"\nexit 0\n' });
  const lib = path.join(h.proj, 'Library');
  fs.mkdirSync(path.join(lib, 'Artifacts'), { recursive: true });
  fs.writeFileSync(path.join(lib, 'SourceAssetDB'), 'lmdb');
  fs.writeFileSync(path.join(lib, 'ArtifactDB'), 'lmdb');
  assert.equal(sharedLibraryReason(h.proj), null, 'a real copy passes');
  const other = path.join(h.ws, 'Other', 'Library');
  fs.cpSync(lib, other, { recursive: true });
  assert.equal(sharedLibraryReason(h.proj), null, 'cp -a style copy shares nothing');
  fs.rmSync(path.join(other, 'SourceAssetDB'));
  fs.linkSync(path.join(lib, 'SourceAssetDB'), path.join(other, 'SourceAssetDB'));
  assert.match(sharedLibraryReason(h.proj), /hardlinked to another tree \(SourceAssetDB have/);
  const out = await h.broker.handle('a1', h.request('lnk.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.result.ok, false);
  assert.match(out.result.reason, /hardlinked to another tree.*Delete it: Camp gives/);
  assert.equal(fs.existsSync(path.join(h.proj, 'unity-ran')), false, 'Unity never ran');
  assert.equal(fs.existsSync(path.join(h.queue, '.failed', 'lnk.json')), true);
  assert.equal(sharedLibraryReason(path.join(h.ws, 'NoLibrary')), null, 'no Library is not a refusal');
});

test('a symlinked Library is refused: it is another tree\'s asset database', async (t) => {
  const h = harness(t);
  const other = path.join(h.ws, 'Main', 'Library');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'ArtifactDB'), 'main');
  fs.symlinkSync(other, path.join(h.proj, 'Library'));
  assert.match(sharedLibraryReason(h.proj), /is a link to .*Main.*Delete it: Camp gives/);
  const out = await h.broker.handle('a1', h.request('sym.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.result.ok, false);
  assert.match(out.result.reason, /is a link to/);
  assert.equal(fs.existsSync(path.join(h.proj, 'unity-ran')), false, 'Unity never ran');
});

test('the Unity flag off rejects, whatever the file says about who asked', async (t) => {
  const h = harness(t, { unity: false });
  const f = h.request('r.json', { project: h.proj, agentId: 'someone-else', unity: true });
  const out = await h.broker.handle('a1', f);
  assert.match(out.result.reason, /Unity broker is off/);
});

test('a run past its timeout has its process group killed', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: '#!/bin/sh\nsleep 30 &\nsleep 30\n' });
  const f = h.request('slow.json', { project: h.proj, timeoutSec: 1 });
  const started = Date.now();
  const out = await h.broker.handle('a1', f);
  assert.equal(out.result.ok, false);
  assert.match(out.result.reason, /timed out after 1s/);
  assert.ok(Date.now() - started < 10000, 'the group died on SIGTERM, well before the sleeps');
  assert.deepEqual(h.displays, { started: 1, stopped: 1 }, 'the display goes down on timeout too');
});

const LOCKING_UNITY = '#!/bin/sh\nmkdir -p "$(dirname "$0")/x" 2>/dev/null\nfor a in "$@"; do [ "$p" = 1 ] && P="$a" && p=0; [ "$a" = -projectPath ] && p=1; done\nmkdir -p "$P/Temp" && : > "$P/Temp/UnityLockfile"\nsleep 30 &\nsleep 30\n';

test('a timeout kill removes the Temp/UnityLockfile the killed Unity left, and the next run is not refused', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: LOCKING_UNITY });
  const lock = path.join(h.proj, 'Temp', 'UnityLockfile');
  const out = await h.broker.handle('a1', h.request('lock-timeout.json', { project: h.proj, timeoutSec: 1 }));
  assert.match(out.result.reason, /timed out after 1s/);
  assert.equal(fs.existsSync(lock), false, 'the lock file is gone after the kill');
});

test('a stall kill removes the Temp/UnityLockfile too', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: LOCKING_UNITY });
  h.broker.deps.stallMinutes = () => 0.01;
  h.broker.deps.stallCheckMs = () => 100;
  const lock = path.join(h.proj, 'Temp', 'UnityLockfile');
  const out = await h.broker.handle('a1', h.request('lock-stall.json', { project: h.proj, timeoutSec: 60 }));
  assert.match(out.result.reason, /^stalled/);
  assert.equal(fs.existsSync(lock), false, 'the lock file is gone after the stall kill');
});

// Leaves its lock and dies, as a run that failed to compile did on 2026-12-21; `ended` marks that it ran.
const CRASHING_UNITY = '#!/bin/sh\nmkdir -p "$4/Temp"\n: > "$4/Temp/UnityLockfile"\n: > "$4/ended"\nexit 1\n';

test('a run that fails on its own has its leftover lock cleared, and the rerun beside an unidentified Unity is not refused', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: CRASHING_UNITY });
  h.broker.deps.unityProcesses = () => [{ pid: process.pid }];
  const lock = path.join(h.proj, 'Temp', 'UnityLockfile');
  for (const id of ['test1b', 'test2']) {
    const out = await h.broker.handle('a1', h.request(`${id}.json`, { project: h.proj, args: ['-quit'] }));
    assert.equal(out.result.exitCode, 1, `${id} ran: ${JSON.stringify(out.result)}`);
    assert.equal(fs.existsSync(lock), false, `${id} left no lock`);
  }
});

test('a request beside a leftover lock and an unidentified Unity that does not hold it runs', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t);
  h.broker.deps.unityProcesses = () => [{ pid: process.pid }];
  fs.mkdirSync(path.join(h.proj, 'Temp'), { recursive: true });
  fs.writeFileSync(path.join(h.proj, 'Temp', 'UnityLockfile'), '');
  const out = await h.broker.handle('a1', h.request('leftover.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
});

test('the lock of an ended run is cleared only once its Unity is gone', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: CRASHING_UNITY });
  const lock = path.join(h.proj, 'Temp', 'UnityLockfile');
  const lockWhileDying = [];
  h.broker.deps.unityProcesses = () => {
    if (!fs.existsSync(path.join(h.proj, 'ended')) || lockWhileDying.length === 3) return [];
    lockWhileDying.push(fs.existsSync(lock));
    return [{ pid: process.pid, projectPath: h.proj }];
  };
  await h.broker.handle('a1', h.request('dying.json', { project: h.proj, args: ['-quit'] }));
  assert.deepEqual(lockWhileDying, [true, true, true], 'the lock stays while that Unity is listed');
  assert.equal(fs.existsSync(lock), false);
});

test('an editor that has the project open when a run ends keeps its lock, and the run still reports', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: CRASHING_UNITY });
  h.broker.deps.unityProcesses = () => (fs.existsSync(path.join(h.proj, 'ended')) ? [{ pid: process.pid, projectPath: h.proj }] : []);
  const out = await h.broker.handle('a1', h.request('opened.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.result.exitCode, 1);
  assert.equal(fs.existsSync(path.join(h.proj, 'Temp', 'UnityLockfile')), true);
});

const HUNG_LOAD_UNITY ='#!/bin/sh\nprintf "Unloading 22 Unused Serialized files (Serialized files now loaded: 0)\\n" > "$6"\nsleep 30 &\nsleep 30\n';
const LOADED_UNITY = '#!/bin/sh\nprintf "[Project] Loading completed in 33.961 seconds\\n" > "$6"\nsleep 30 &\nsleep 30\n';

test('a -runTests run silent before the project finished loading is killed on the short load window, with where the log stopped', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: HUNG_LOAD_UNITY });
  h.broker.deps.loadStallMinutes = () => 0.01;
  h.broker.deps.stallCheckMs = () => 100;
  const out = await h.broker.handle('a1', h.request('load-hang.json', { project: h.proj, timeoutSec: 60, args: ['-runTests'] }));
  assert.match(out.result.reason, /^stalled/);
  assert.match(out.result.reason, /hung while loading the project/);
  assert.match(out.result.reason, /Unloading 22 Unused Serialized files/);
});

test('the load window does not apply once the project loaded, or to a run that is not -runTests', { skip: process.platform !== 'linux' }, async (t) => {
  const { effectiveStallMinutes, runScanKey } = loadTs('src/main/unityBroker.ts');
  const dir = tmp('md-load-window-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'unity.log');
  fs.writeFileSync(log, 'Unloading 22 Unused Serialized files\n');
  const k1 = runScanKey('a/r1', 1000), k2 = runScanKey('a/r2', 2000), k3 = runScanKey('a/r3', 3000);
  const mins = (cfg, rt, k) => effectiveStallMinutes(cfg, rt, log, undefined, k);
  assert.deepEqual(mins(undefined, true, k1), { minutes: 10, loading: true });
  assert.deepEqual(mins(undefined, false, k1), { minutes: 15, loading: false });
  assert.deepEqual(mins(30, true, k1), { minutes: 30, loading: false }, 'a configured value is final');
  // The same path rewritten (same or larger size) by a new run is scanned from its start.
  const unloading = fs.readFileSync(log, 'utf8');
  fs.writeFileSync(log, '[Project] Loading completed in 33.9 seconds\n'.padEnd(unloading.length + 10, ' '));
  assert.deepEqual(mins(undefined, true, k2), { minutes: 45, loading: false });
  // A later run on the same path with no marker gets the load window again.
  fs.writeFileSync(log, 'Unloading only, a new run\n'.repeat(5));
  assert.deepEqual(mins(undefined, true, k3), { minutes: 10, loading: true });
});

const MODE_LINE = '[MODES] Loading mode Default (0) for mode-current-id-x';
/** Hangs where the real hung logs end: after the mode load, before the first asset unload. */
const STARTUP_HANG = `printf '${MODE_LINE}\\nUnloading 22 Unused Serialized files (Serialized files now loaded: 0)\\n' > "$6"\nsleep 30 &\nsleep 30\n`;
/** The first launch hangs at startup; the rerun finds the hung log kept beside it and finishes. */
const HANGS_ONCE = `#!/bin/sh\nif [ -f "$(dirname "$6")/unity.startup-hang.log" ]; then echo 'Unloading 5 unused Assets / (1 MB).' > "$6"; exit 0; fi\n${STARTUP_HANG}`;

function startupHarness(t, unityScript) {
  const h = harness(t, { unityScript });
  h.broker.deps.startupStallMinutes = () => 0.01;
  h.broker.deps.stallCheckMs = () => 100;
  return h;
}
const rowsOf = (h, kind) => h.logs.filter((e) => e.kind === kind);

test('a hang at editor startup is killed on the short window and rerun once by itself, counted as one run', { skip: process.platform !== 'linux' }, async (t) => {
  const h = startupHarness(t, HANGS_ONCE);
  const out = await h.broker.handle('a1', h.request('startup.json', { project: h.proj, timeoutSec: 60 }));
  assert.equal(out.result.ok, true, out.result.reason);
  assert.deepEqual([rowsOf(h, 'unity-startup-hang').length, rowsOf(h, 'unity-run').length, h.notes.length], [1, 1, 1], 'one hang row, one run, one mail');
  assert.equal(rowsOf(h, 'unity-startup-rerun')[0].ok, true);
  const dir = path.join(h.hive, 'agents', 'a1', 'unity-results', 'startup');
  assert.match(fs.readFileSync(path.join(dir, 'unity.startup-hang.log'), 'utf8'), /Unused Serialized/);
  const state = fs.readFileSync(rowsOf(h, 'unity-startup-hang')[0].state, 'utf8');
  assert.match(state, /== process \d+: sleep 30/, 'the hung processes are listed');
  assert.match(state, /-- threads[^\n]*\n\d+ sleep S /);
  assert.match(state, /-- open files\n0 /);
  assert.ok(!out.result.outputs.some((o) => /startup-hang/.test(o)), 'the evidence files are not outputs of the run');
});

test('a second hang at startup goes to the worker as a failure that names startup, after exactly two launches', { skip: process.platform !== 'linux' }, async (t) => {
  const h = startupHarness(t, `#!/bin/sh\n${STARTUP_HANG}`);
  const out = await h.broker.handle('a1', h.request('twice.json', { project: h.proj, timeoutSec: 60 }));
  assert.match(out.result.reason, /^stalled: .*hung while starting the editor.*twice in a row/);
  assert.equal(rowsOf(h, 'unity-startup-hang').length, 2);
  assert.equal(rowsOf(h, 'unity-startup-rerun')[0].ok, false);
  assert.equal(h.displays.started, 2);
  const { outcomeOf } = loadTs('src/main/unityRepeat.ts');
  assert.equal(outcomeOf(out.result), null, 'a startup hang does not count toward the repeat limit');
});

// The requester may give up while the request holds its slot with no Unity up, or while one is being killed.
for (const [when, launches, arm] of [
  ['while its first display starts', 0, (h, cancel) => atDisplayStart(h, 1, cancel)],
  ['while its startup hang is being killed', 1, (h, cancel) => atHangRow(h, cancel)],
  ['between the hung attempt and the rerun', 1, (h, cancel) => atDisplayStop(h, cancel)],
  ['while the rerun\'s display starts', 1, (h, cancel) => atDisplayStart(h, 2, cancel)],
]) {
  test(`a system run withdrawn ${when} starts no more Unity and frees its slot`, { skip: process.platform !== 'linux' }, async (t) => {
    const h = startupHarness(t, `#!/bin/sh\necho x >> "$MD_UNITY_OUT/launched"\n${STARTUP_HANG}`);
    const q = path.join(h.hive, 'unity-preflight', 'requests');
    fs.mkdirSync(q, { recursive: true });
    const f = path.join(q, 'gate1.json');
    fs.writeFileSync(f, JSON.stringify({ project: h.proj, args: ['-quit'], timeoutSec: 60 }));
    const answers = [];
    arm(h, () => answers.push(h.broker.cancelPreflight('gate1')));
    const out = await h.broker.handlePreflight(f);
    assert.deepEqual(answers, [true], 'the cancel was taken');
    const marks = path.join(h.hive, 'unity-preflight', 'results', 'gate1', 'launched');
    assert.equal(fs.existsSync(marks) ? fs.readFileSync(marks, 'utf8').trim().split('\n').length : 0, launches);
    assert.equal(out.result.ok, false);
    assert.match(out.result.reason, /^(cancelled by its requester|stalled)/);
    assert.equal(h.displays.stopped, h.displays.started, 'every display came down');
    assert.deepEqual(h.broker.activeRuns(), []);
    assert.equal(h.broker.cancelPreflight('gate1'), false, 'the slot is free');
  });
}

/** Runs `cancel` while the nth private display is coming up. */
function atDisplayStart(h, nth, cancel) {
  const start = h.broker.deps.startDisplay;
  h.broker.deps.startDisplay = async () => { const d = await start(); if (h.displays.started === nth) cancel(); return d; };
}
/** Runs `cancel` as the first attempt's display comes down: its result is settled and no rerun has started. */
function atDisplayStop(h, cancel) {
  const start = h.broker.deps.startDisplay;
  h.broker.deps.startDisplay = async () => {
    const d = await start();
    return { ...d, stop: async () => { if (h.displays.stopped === 0) cancel(); await d.stop(); } };
  };
}
/** Runs `cancel` once the hang's kill is under way. */
function atHangRow(h, cancel) {
  h.broker.deps.log = (e) => {
    h.logs.push(e);
    if (e.kind === 'unity-startup-hang') setImmediate(cancel);
  };
}

test('past the first asset unload, or with the setting at 0, a silent run keeps the normal window and is not rerun', { skip: process.platform !== 'linux' }, async (t) => {
  const past = startupHarness(t, `#!/bin/sh\nprintf '${MODE_LINE}\\nUnloading 5691 unused Assets / (3.8 MB).\\n' > "$6"\nsleep 30 &\nsleep 30\n`);
  const off = startupHarness(t, `#!/bin/sh\n${STARTUP_HANG}`);
  off.broker.deps.startupStallMinutes = () => 0;
  for (const h of [past, off]) {
    h.broker.deps.stallMinutes = () => 0.02;
    const out = await h.broker.handle('a1', h.request('quiet.json', { project: h.proj, timeoutSec: 60 }));
    assert.match(out.result.reason, /for 0\.02 minutes/);
    assert.doesNotMatch(out.result.reason, /starting the editor/);
    assert.deepEqual([rowsOf(h, 'unity-startup-hang').length, h.displays.started], [0, 1]);
  }
});

test('a lock file no live Unity holds is cleared when the next run is submitted', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: '#!/bin/sh\nexit 0\n' });
  fs.mkdirSync(path.join(h.proj, 'Temp'), { recursive: true });
  const lock = path.join(h.proj, 'Temp', 'UnityLockfile');
  fs.writeFileSync(lock, '');
  await h.broker.handle('a1', h.request('lock-clean.json', { project: h.proj }));
  assert.equal(fs.existsSync(lock), false, 'a stale lock is cleared at submit, not refused');
});

test('a second request on a busy project waits in the queue', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: '#!/bin/sh\nsleep 1\n' });
  const a = h.broker.handle('a1', h.request('a.json', { project: h.proj }));
  const second = h.request('b.json', { project: h.proj });
  const b = await h.broker.handle('a1', second);
  assert.equal(b.status, 'deferred');
  assert.equal(fs.existsSync(second), true);
  await a;
});

test('Unity always gets -batchmode and -force-vulkan from the harness', () => {
  assert.deepEqual(unityCommand('/U', '/p', '/l', 'A.B', ['-quit']),
    ['/U', '-batchmode', '-force-vulkan', '-projectPath', '/p', '-logFile', '/l', '-executeMethod', 'A.B', '-quit']);
  assert.deepEqual(unityCommand('/U', '/p', '/l', undefined, []), ['/U', '-batchmode', '-force-vulkan', '-projectPath', '/p', '-logFile', '/l']);
  assert.equal(buildUnityArgs(['-force-vulkan'], '/r').ok, false, 'not an agent-supplied flag');
  assert.match(unityPromptText('/q', '/r'), /-force-vulkan/);
});

test('Unity env: private DISPLAY wins, the X cookie and Wayland socket are dropped', () => {
  const env = unityEnv({ DISPLAY: ':0', XAUTHORITY: '/home/u/.Xauthority', WAYLAND_DISPLAY: 'wayland-0', KEEP: '1' }, { PROBE: 'x' }, 7, '/out');
  assert.equal(env.DISPLAY, ':7');
  assert.equal('XAUTHORITY' in env, false);
  assert.equal('WAYLAND_DISPLAY' in env, false);
  assert.equal(env.KEEP, '1');
  assert.equal(env.PROBE, 'x');
  assert.equal(env.MD_UNITY_OUT, '/out');
  assert.equal(unityEnv({}, { LBS_NO_TELEMETRY: '0' }, 7, '/out').LBS_NO_TELEMETRY, '1', 'games stay silent');
});

test('the display helper line parses, and display :0 is never accepted', () => {
  assert.deepEqual(parseDisplayLine('DISPLAY 3 1234\n'), { ok: true, display: 3, serverPid: 1234 });
  assert.match(parseDisplayLine('DISPLAY 0 1234').reason, /:0/);
  assert.deepEqual(parseDisplayLine('ERROR python3-xlib is not installed'), { ok: false, reason: 'python3-xlib is not installed' });
  assert.equal(parseDisplayLine('garbage').ok, false);
  assert.equal(parseDisplayLine('').ok, false);
});

test('Xvfb is preferred over Xephyr when both are on PATH', (t) => {
  const a = tmp('md-unity-path-a-');
  const b = tmp('md-unity-path-b-');
  t.after(() => { fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(a, 'Xephyr'), '', { mode: 0o755 });
  assert.equal(pickDisplayServer(`${a}:${b}`), path.join(a, 'Xephyr'));
  fs.writeFileSync(path.join(b, 'Xvfb'), '', { mode: 0o755 });
  assert.equal(pickDisplayServer(`${a}:${b}`), path.join(b, 'Xvfb'));
  fs.writeFileSync(path.join(a, 'notexec'), '', { mode: 0o644 });
  assert.equal(findOnPath('notexec', a), null);
  assert.equal(pickDisplayServer(''), null);
});

test('no private display means no run: the request fails and Unity never starts', async (t) => {
  const h = harness(t, { displayError: 'neither Xvfb nor Xephyr is installed', unityScript: '#!/bin/sh\ntouch "$MD_UNITY_OUT/ran"\n' });
  const out = await h.broker.handle('a1', h.request('nod.json', { project: h.proj }));
  assert.equal(out.result.ok, false);
  assert.match(out.result.reason, /could not start a private display, so Unity was not run: neither Xvfb nor Xephyr/);
  assert.deepEqual(out.result.outputs, []);
});

test('the real helper reports a server that never made its socket, and leaves nothing running', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = tmp('md-unity-helper-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { UNITY_DISPLAY_HELPER } = loadTs('src/main/unityDisplayHelper.ts');
  const helper = path.join(dir, 'unity-display.py');
  fs.writeFileSync(helper, UNITY_DISPLAY_HELPER);
  // A stand-in "Xvfb": reports display 98765 on -displayfd, then idles like a server.
  const server = path.join(dir, 'Xvfb');
  fs.writeFileSync(server, '#!/bin/sh\nfd=$2\necho 98765 >&$fd\nexec sleep 60\n', { mode: 0o755 });
  const r = await startPrivateDisplay(helper, server, process.env, 10);
  assert.match(r.error, /display :98765 has no socket/);
  const left = require('node:child_process').spawnSync('pgrep', ['-f', server]).stdout.toString().trim();
  await new Promise((res) => setTimeout(res, 500));
  const after = require('node:child_process').spawnSync('pgrep', ['-f', server]).stdout.toString().trim();
  assert.equal(after, '', `stand-in server still running (${left})`);
});

test('each run gets a private PlayerPrefs folder laid over the shared one', () => {
  const settings = 'PlayerSettings:\n  companyName: DefaultCompany\n  productName: SphereSurvivors\n';
  assert.equal(playerPrefsDir('/home/me', settings), '/home/me/.config/unity3d/DefaultCompany/SphereSurvivors');
  assert.equal(playerPrefsDir('/home/me', '  companyName: ../x\n  productName: Game\n'), null, 'a path-like name is refused');
  assert.equal(playerPrefsDir('/home/me', 'nothing here'), null);
  const argv = bwrapArgv({ project: '/p', resultsDir: '/r', userDirs: ['/home/me/.config/unity3d'], gpuNodes: [], x11Socket: null, unshareNet: true,
    overlays: [{ src: '/r/player-prefs', dst: '/home/me/.config/unity3d/DefaultCompany/SphereSurvivors' }], hiddenDirs: [], command: ['unity'] });
  const user = argv.indexOf('/home/me/.config/unity3d');
  const over = argv.indexOf('/r/player-prefs');
  assert.ok(user > 0 && over > user, 'the overlay is bound after the shared user dir, so it wins');
  assert.equal(argv[over + 1], '/home/me/.config/unity3d/DefaultCompany/SphereSurvivors');
});

test('with a scratch root, results land under <root>/<agent>/unity-results, not the hive', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { resultsRoot: (home) => path.join(home, 'scratch') });
  const out = await h.broker.handle('a1', h.request('r1.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
  assert.equal(out.resultPath, path.join(h.home, 'scratch', 'a1', 'unity-results', 'r1', 'result.json'));
  assert.deepEqual(out.result.outputs, ['shot.png']);
  assert.equal(fs.existsSync(path.join(h.hive, 'agents', 'a1', 'unity-results')), false);
});

test('a scratch root that cannot be created falls back to the agent folder', () => {
  const home = tmp('md-unity-base-');
  try {
    const blocker = path.join(home, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    assert.equal(unityResultsBase('/hive/agents/a1', 'a1', path.join(blocker, 'scratch')), '/hive/agents/a1/unity-results');
    assert.equal(unityResultsBase('/hive/agents/a1', 'a1', null), '/hive/agents/a1/unity-results');
    assert.equal(unityResultsBase('/hive/agents/a1', 'a1', path.join(home, 's')), path.join(home, 's', 'a1', 'unity-results'));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a scratch root reached through a symlink binds and reports its real path', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { resultsRoot: (home) => path.join(home, 'scratch-link') });
  const real = path.join(h.home, 'scratch-real');
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(h.home, 'scratch-link'));
  const argLog = path.join(h.home, 'bwrap-args');
  fs.writeFileSync(path.join(h.home, 'bwrap'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argLog}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  const out = await h.broker.handle('a1', h.request('r1.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
  const resDir = path.join(real, 'a1', 'unity-results', 'r1');
  assert.equal(out.resultPath, path.join(resDir, 'result.json'));
  const argv = fs.readFileSync(argLog, 'utf8').split('\n');
  const i = argv.findIndex((a, k) => a === '--bind' && argv[k + 1] === resDir);
  assert.notEqual(i, -1, `bwrap binds ${resDir}: ${argv.join(' ')}`);
  assert.equal(argv[i + 2], resDir);
  assert.equal(argv.some((a) => a.includes('scratch-link')), false, 'no bwrap arg names the symlink');
  assert.equal(unityResultsBase('/hive/agents/a1', 'a1', path.join(h.home, 'scratch-link'), false), path.join(real, 'a1', 'unity-results'),
    'the prompt path agents see matches where results land');
});

test('an existing results name in the scratch root, symlink or not, is never reused', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { resultsRoot: (home) => path.join(home, 'scratch') });
  const elsewhere = path.join(h.home, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(h.home, 'scratch', 'a1', 'unity-results'), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(h.home, 'scratch', 'a1', 'unity-results', 'r1'));
  const out = await h.broker.handle('a1', h.request('r1.json', { project: h.proj }));
  assert.equal(out.result.ok, true, 'an existing name gets a fresh -2 folder, never the symlink');
  assert.match(out.resultPath, /unity-results\/r1-2\/result\.json$/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('a results folder that cannot be made releases the project instead of holding it until restart', async (t) => {
  const h = harness(t);
  fs.writeFileSync(path.join(h.hive, 'agents', 'a1', 'unity-results'), 'not a folder');
  const first = await h.broker.handle('a1', h.request('r1.json', { project: h.proj }));
  assert.equal(first.status, 'deferred');
  assert.match(first.reason, /could not prepare the results folder/);
  const second = await h.broker.handle('a1', h.request('r2.json', { project: h.proj }));
  assert.doesNotMatch(second.reason ?? '', /holds/);
});

// A -runTests run whose filter matched nothing exits 0 with no results.xml (or total="0");
// that must not read as green.
const XML_HEAD = '<?xml version="1.0" encoding="utf-8"?>\n';
function runTestsResult(t, xml) {
  // $6 is the log path; results.xml goes where -testResults points (the arg after it).
  const script = '#!/bin/sh\necho log > "$6"\nwhile [ $# -gt 0 ]; do if [ "$1" = "-testResults" ]; then OUT="$2"; fi; shift; done\n'
    + (xml === null ? '' : `cat > "$OUT" <<'XMLEOF'\n${xml}\nXMLEOF\n`) + 'exit 0\n';
  return harness(t, { unityScript: script });
}
// A run earlyoom killed goes back to the queue once; the result under test is the one it reports.
async function runTests(h, id, args) {
  const file = h.request(`${id}.json`, { project: h.proj, args });
  let out = await h.broker.handle('a1', file);
  if (out.status === 'deferred') out = await h.broker.handle('a1', file);
  return out.result;
}
const RUN_ARGS = ['-runTests', '-testPlatform', 'EditMode', '-testFilter', 'Ns.Foo', '-quit'];

test('testRunProblem: only -runTests requests are judged', () => {
  assert.equal(testRunProblem(['-quit'], '/nonexistent'), null);
  assert.equal(testRunProblem(undefined, '/nonexistent'), null);
  assert.match(testRunProblem(['-runTests', '-quit'], '/nonexistent'), /no tests ran/);
});

test('-runTests with no results.xml is ok:false "no tests ran"', { skip: process.platform !== 'linux' }, async (t) => {
  const r = await runTests(runTestsResult(t, null), 'z1', RUN_ARGS);
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 0);
  assert.match(r.reason, /^no tests ran/);
  assert.match(r.reason, /namespace-qualified/);
});

test('-runTests whose <test-run> total is 0 is ok:false "no tests ran"', { skip: process.platform !== 'linux' }, async (t) => {
  const r = await runTests(runTestsResult(t, XML_HEAD + '<test-run id="2" testcasecount="0" result="Passed" total="0" passed="0" failed="0">'), 'z2', RUN_ARGS);
  assert.equal(r.ok, false);
  assert.match(r.reason, /^no tests ran/);
});

test('-runTests that ran tests stays ok', { skip: process.platform !== 'linux' }, async (t) => {
  const r = await runTests(runTestsResult(t, XML_HEAD + '<test-run id="2" testcasecount="3" result="Passed" total="3" passed="3" failed="0">'), 'z3', RUN_ARGS);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.reason, undefined);
});

test('-runTests with an explicit -testResults name is judged by that file', { skip: process.platform !== 'linux' }, async (t) => {
  const h = runTestsResult(t, XML_HEAD + '<test-run total="2" passed="2">');
  const r = await runTests(h, 'z4', ['-runTests', '-testResults', 'mine.xml', '-quit']);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.outputs.includes('mine.xml'), true);
});

test('a failing exit code keeps its own reason on a -runTests run', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: '#!/bin/sh\necho log > "$6"\nexit 2\n' });
  const r = await runTests(h, 'z5', RUN_ARGS);
  assert.equal(r.ok, false);
  assert.match(r.reason, /Unity exited with code 2/);
});

test('a non-runTests request with no results.xml is unaffected', { skip: process.platform !== 'linux' }, async (t) => {
  const r = await runTests(harness(t), 'z6', ['-quit']);
  assert.equal(r.ok, true, JSON.stringify(r));
});

// earlyoom (-m 10 --prefer Unity) SIGTERMs batch Unity mid-import; the broker must say so,
// not "the -testFilter matched nothing". Contract: BrokerDeps.earlyoomJournal(sinceMs) returns
// the system journal text since that epoch-ms (the app runs `journalctl --since`); the broker
// asks only when a -runTests run ends without results or with a non-zero exit/signal.
const OOM_LINE = 'Nov 23 19:31:02 devbox earlyoom[1432]: sending SIGTERM to process 88123 uid 1000 "Unity": oom_score 812, VmRSS 11204 MiB, cgroup /user.slice';
const OOM_REASON = /killed by earlyoom \(low memory\)/;
function unityScriptThat(tail, xml) {
  return '#!/bin/sh\necho log > "$6"\nwhile [ $# -gt 0 ]; do if [ "$1" = "-testResults" ]; then OUT="$2"; fi; shift; done\n'
    + (xml ? `cat > "$OUT" <<'XMLEOF'\n${xml}\nXMLEOF\n` : '') + tail + '\n';
}
function journalStub(text) {
  const calls = [];
  const fn = async (sinceMs) => { calls.push(sinceMs); if (text instanceof Error) throw text; return text; };
  fn.calls = calls;
  return fn;
}
function assertEarlyoom(r) {
  assert.equal(r.ok, false);
  assert.match(r.reason, OOM_REASON);
  assert.match(r.reason, /not a test failure/);
  assert.match(r.reason, /retry when memory is free/);
  assert.ok(r.reason.includes('sending SIGTERM to process 88123'), `reason quotes the journal line: ${r.reason}`);
  assert.doesNotMatch(r.reason, /matched nothing|namespace-qualified/);
}
const LINUX = { skip: process.platform !== 'linux' };

test('earlyoom: a kill line for another run\'s Unity is not blamed on this one', LINUX, async (t) => {
  const other = OOM_LINE.replace('process 88123', 'process 99001');
  const h = harness(t, { unityScript: unityScriptThat('exit 1'), journal: journalStub(other) });
  const r = await runTests(h, 'x1', RUN_ARGS);
  assert.doesNotMatch(r.reason, /earlyoom/);
  assert.equal(h.logs.some((e) => e.kind === 'unity-earlyoom-retry'), false);
});

test('earlyoom: this run\'s kill is found behind another run\'s', LINUX, async (t) => {
  const other = OOM_LINE.replace('process 88123', 'process 99001');
  const h = harness(t, { unityScript: unityScriptThat('exit 143'), journal: journalStub(`${other}\n${OOM_LINE}`) });
  assertEarlyoom(await runTests(h, 'x2', RUN_ARGS));
});

test('earlyoom: Unity killed by SIGTERM with an earlyoom journal line reports earlyoom', LINUX, async (t) => {
  const j = journalStub(OOM_LINE + '\n');
  const h = harness(t, { unityScript: unityScriptThat('kill -TERM $$'), journal: j });
  assertEarlyoom(await runTests(h, 'o1', RUN_ARGS));
});

test('earlyoom: Unity exiting 143 (SIGTERM through bwrap) with an earlyoom line reports earlyoom', LINUX, async (t) => {
  const h = harness(t, { unityScript: unityScriptThat('exit 143'), journal: journalStub(OOM_LINE) });
  const r = await runTests(h, 'o2', RUN_ARGS);
  assertEarlyoom(r);
  assert.equal(r.exitCode, 143);
});

test('earlyoom: a graceful exit 0 with no results.xml but an earlyoom line still reports earlyoom (the scorp-edit-2 case)', LINUX, async (t) => {
  const h = harness(t, { unityScript: unityScriptThat('exit 0'), journal: journalStub(OOM_LINE) });
  assertEarlyoom(await runTests(h, 'o3', RUN_ARGS));
});

test('earlyoom: SIGKILL lines count too', LINUX, async (t) => {
  const line = OOM_LINE.replace('SIGTERM', 'SIGKILL');
  const h = harness(t, { unityScript: unityScriptThat('kill -KILL $$'), journal: journalStub(line) });
  const r = await runTests(h, 'o4', RUN_ARGS);
  assert.match(r.reason, OOM_REASON);
  assert.ok(r.reason.includes('sending SIGKILL'));
});

test('earlyoom: the journal is asked from this run\'s start, not from the epoch', LINUX, async (t) => {
  const j = journalStub(OOM_LINE);
  const h = harness(t, { unityScript: unityScriptThat('exit 0'), journal: j });
  const before = Date.now();
  await runTests(h, 'o5', RUN_ARGS);
  assert.equal(j.calls.length, 2, 'the run and its one retry');
  for (const since of j.calls) assert.ok(since >= before - 1000 && since <= Date.now(), `sinceMs ${since} is the run start`);
});

test('no earlyoom line: exit 0 with no results.xml still says the filter matched nothing', LINUX, async (t) => {
  const h = harness(t, { unityScript: unityScriptThat('exit 0'), journal: journalStub('Nov 23 19:31:02 host kernel: unrelated\n') });
  const r = await runTests(h, 'n1', RUN_ARGS);
  assert.match(r.reason, /^no tests ran: the -testFilter matched nothing/);
  assert.doesNotMatch(r.reason, /earlyoom/);
});

test('no earlyoom line: exit 0 with total="0" still says the filter matched nothing', LINUX, async (t) => {
  const xml = XML_HEAD + '<test-run total="0" passed="0" failed="0"></test-run>';
  const h = harness(t, { unityScript: unityScriptThat('exit 0', xml), journal: journalStub('') });
  assert.match((await runTests(h, 'n2', RUN_ARGS)).reason, /matched nothing/);
});

test('no earlyoom line: a SIGTERM kill keeps "Unity was killed by SIGTERM" and never claims earlyoom', LINUX, async (t) => {
  const h = harness(t, { unityScript: unityScriptThat('kill -TERM $$'), journal: journalStub('') });
  const r = await runTests(h, 'n3', RUN_ARGS);
  assert.match(r.reason, /killed by SIGTERM|exited with code 143/);
  assert.doesNotMatch(r.reason, /earlyoom|matched nothing/);
});

test('an earlyoom line for some other process does not blame earlyoom for an empty filter result', LINUX, async (t) => {
  const other = 'Nov 23 19:31:02 devbox earlyoom[1432]: sending SIGTERM to process 555 uid 1000 "chrome": oom_score 700';
  const h = harness(t, { unityScript: unityScriptThat('exit 0'), journal: journalStub(other) });
  assert.match((await runTests(h, 'n4', RUN_ARGS)).reason, /matched nothing/);
});

test('a green run never reads the journal or mentions earlyoom', LINUX, async (t) => {
  const xml = XML_HEAD + '<test-run total="3" passed="3" failed="0"></test-run>';
  const j = journalStub(OOM_LINE);
  const h = harness(t, { unityScript: unityScriptThat('exit 0', xml), journal: j });
  const r = await runTests(h, 'g1', RUN_ARGS);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(j.calls, []);
});

test('a journal that throws falls back to the plain reason', LINUX, async (t) => {
  const h = harness(t, { unityScript: unityScriptThat('exit 0'), journal: journalStub(new Error('journalctl missing')) });
  const r = await runTests(h, 'e1', RUN_ARGS);
  assert.equal(r.ok, false);
  assert.match(r.reason, /matched nothing/);
});

test('earlyoomJournalArgs selects by identifier (-t) and greps the message, never the word earlyoom', () => {
  const args = earlyoomJournalArgs(1_700_000_000_500);
  const t = args.indexOf('-t');
  assert.ok(t >= 0 && args[t + 1] === 'earlyoom');
  assert.equal(args[args.indexOf('--grep') + 1], 'sending SIG');
  assert.ok(args.includes('@1700000000'));
});

test('a broker-launched Unity (and so LightBaker under it) runs at low CPU priority and the normal disk class, so it never holds a Unity slot starved', { skip: process.platform !== 'linux' }, async (t) => {
  const { AGENT_PRIORITY } = loadTs('src/main/agentScope.ts');
  const h = harness(t, { unityScript: '#!/bin/sh\ncut -d")" -f2 /proc/$$/stat | cut -d" " -f18 > "$MD_UNITY_OUT/nice.txt"\n(ionice -p $$ || echo none) > "$MD_UNITY_OUT/ionice.txt"\nexit 0\n' });
  const out = await h.broker.handle('a1', h.request('prio.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  const resDir = path.join(h.hive, 'agents', 'a1', 'unity-results', 'prio');
  const stat = fs.readFileSync('/proc/self/stat', 'utf8');
  const ownNice = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[16]);
  assert.equal(Number(fs.readFileSync(path.join(resDir, 'nice.txt'), 'utf8').trim()), Math.min(19, ownNice + AGENT_PRIORITY.nice));
  const io = fs.readFileSync(path.join(resDir, 'ionice.txt'), 'utf8').trim();
  if (io === 'none') { t.diagnostic('ionice unavailable; IO class not checked'); return; }
  assert.match(io, /^best-effort/);
});

// A -runTests run that exits 2 after Unity finished its test run reports the failed counts
// from its results XML, not "exited with code 2". An environment cause still wins when the run
// did not finish its tests.
const { testFailureReason } = loadTs('src/main/unityBroker.ts');
const TESTS_FAILED_LOG = path.join(LOG_FIXTURES, 'tests-failed-2026-12-05.log');
const TWO_FAILED_XML = fs.readFileSync(path.join(__dirname, 'fixtures', 'unity-results', 'editmode-two-failed.xml'), 'utf8');

test('testFailureReason names the failed counts and the first failure from results.xml', () => {
  const dir = tmp('tfr-');
  fs.writeFileSync(path.join(dir, 'test-results.xml'), TWO_FAILED_XML);
  assert.equal(testFailureReason(['-runTests', '-quit'], dir),
    'tests failed: 2 of 3 (1 passed, 0 skipped); first: Ns.Cls.Fails: Expected: 1');
});

test('testFailureReason is null without a results.xml or without failures', () => {
  const dir = tmp('tfr-none-');
  assert.equal(testFailureReason(['-runTests'], dir), null);
  fs.writeFileSync(path.join(dir, 'test-results.xml'), XML_HEAD + '<test-run total="2" passed="2" failed="0" skipped="0">');
  assert.equal(testFailureReason(['-runTests'], dir), null);
  assert.equal(testFailureReason(['-quit'], dir), null);
});

test('-runTests exiting 2 after its test run reports the failed counts, environment stays false', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: `#!/bin/sh\ncat ${TESTS_FAILED_LOG} > "$6"\ncp ${path.join(__dirname, 'fixtures', 'unity-results', 'editmode-two-failed.xml')} "$MD_UNITY_OUT/test-results.xml"\nexit 2\n` });
  const r = await runTests(h, 'tf1', RUN_ARGS);
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 2);
  assert.equal(r.reason, 'tests failed: 2 of 3 (1 passed, 0 skipped); first: Ns.Cls.Fails: Expected: 1', JSON.stringify(r));
  assert.ok(!r.environment, 'a test failure is not an environment failure');
});

test('an environment cause still wins: a run that stopped before its tests names the cache', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: `#!/bin/sh\ncat ${path.join(LOG_FIXTURES, 'erofs-2026-12-02.log')} > "$6"\nexit 1\n` });
  const r = await runTests(h, 'tf2', RUN_ARGS);
  assert.equal(r.ok, false);
  assert.match(r.reason, /package cache not writable/);
  assert.equal(r.environment, true);
});

test('exit 2 without the completed-test line keeps the plain reason', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: `#!/bin/sh\ncat ${path.join(LOG_FIXTURES, 'erofs-2026-12-02.log')} > "$6"\ncp ${path.join(__dirname, 'fixtures', 'unity-results', 'editmode-two-failed.xml')} "$MD_UNITY_OUT/test-results.xml"\nexit 2\n` });
  const r = await runTests(h, 'tf3', RUN_ARGS);
  assert.match(r.reason, /Unity exited with code 2; see unity.log/);
  assert.ok(!r.environment);
});

// A checkout lacking a listed gitignored folder: the run is refused by name when the main checkout lacks it too,
// and when the main checkout has it the broker makes the mount point for the run and removes it after.
test('a listed gitignored folder missing from the main checkout refuses the run by name', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { assets: { source: path.join(os.tmpdir(), 'no-such-main-checkout'), folders: ['Assets/Protofactor'] } });
  const r = await runTests(h, 'ga1', ['-quit']);
  assert.equal(r.ok, false);
  assert.match(r.reason, /gitignored asset folder "Assets\/Protofactor" is missing from its main checkout/);
  assert.equal(fs.existsSync(path.join(h.proj, 'Assets', 'Protofactor')), false, 'no mount point made for a refused run');
});

// Real Unity deletes a tracked .meta whose asset is missing on import; this stand-in does the same, so a
// run the broker let through on a checkout lacking its gitignored payload deletes tracked files.
const ORPHAN_DELETING_UNITY = '#!/bin/sh\ncd "$4" && find Assets -name "*.meta" | while read m; do [ -e "${m%.meta}" ] || rm "$m"; done\necho ran > "$6"\nexit 0\n';
test('a checkout whose tracked metas have no asset is refused before Unity can delete them', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: ORPHAN_DELETING_UNITY });
  const { execFileSync } = require('node:child_process');
  fs.mkdirSync(path.join(h.proj, 'Assets', 'Pack'), { recursive: true });
  fs.writeFileSync(path.join(h.proj, '.gitignore'), 'Assets/Pack/*.png\n');
  fs.writeFileSync(path.join(h.proj, 'Assets', 'Pack', 'a.png.meta'), 'guid: 1\n');
  fs.writeFileSync(path.join(h.proj, 'Assets', 'Pack.meta'), 'guid: 2\n');
  const g = (...a) => execFileSync('git', ['-C', h.proj, ...a], { encoding: 'utf8' });
  g('init', '-q'); g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'metas only');
  const r = await runTests(h, 'om1', ['-quit']);
  assert.equal(r.ok, false);
  assert.match(r.reason, /1 tracked \.meta files? .*Assets\/Pack\/a\.png\.meta/);
  assert.equal(g('status', '--porcelain'), '', 'no tracked file deleted');
});

test('a listed gitignored folder the main checkout has is mounted for the run and its mount point removed after', { skip: process.platform !== 'linux' }, async (t) => {
  const main = path.join(tmp('gia-main-'), 'Main');
  fs.mkdirSync(path.join(main, 'Assets', 'Protofactor'), { recursive: true });
  fs.writeFileSync(path.join(main, 'Assets', 'Protofactor', 'a.fbx.meta'), 'guid: 1\n');
  // The stand-in bwrap binds nothing, so the broker's mount point is what the run can see: the script reports it.
  const script = [
    "#!/bin/sh",
    "P=''; L=''; prev=''",
    "for a in \"$@\"; do if [ \"$prev\" = \"-projectPath\" ]; then P=\"$a\"; fi; if [ \"$prev\" = \"-logFile\" ]; then L=\"$a\"; fi; prev=\"$a\"; done",
    "if [ -d \"$P/Assets/Protofactor\" ]; then echo present > \"$L\"; else echo absent > \"$L\"; fi",
    "exit 0", ""
  ].join("\n");
  const h = harness(t, { assets: { source: main, folders: ['Assets/Protofactor'] }, unityScript: script });
  const r = await runTests(h, 'ga2', ['-quit']);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.readFileSync(r.logPath, 'utf8').trim(), 'present', 'the run saw the folder');
  assert.equal(fs.existsSync(path.join(h.proj, 'Assets', 'Protofactor')), false, 'the mount point is removed after the run');
});

test('a mount point folder the checkout already had (empty) is left in place after the run', { skip: process.platform !== 'linux' }, async (t) => {
  const main = path.join(tmp('gia-main-'), 'Main');
  fs.mkdirSync(path.join(main, 'Assets', 'Protofactor'), { recursive: true });
  fs.writeFileSync(path.join(main, 'Assets', 'Protofactor', 'a.fbx.meta'), 'guid: 1\n');
  const h = harness(t, { assets: { source: main, folders: ['Assets/Protofactor'] } });
  fs.mkdirSync(path.join(h.proj, 'Assets', 'Protofactor'), { recursive: true });
  const r = await runTests(h, 'ga3', ['-quit']);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.existsSync(path.join(h.proj, 'Assets', 'Protofactor')), true, 'the checkout\'s own empty folder stays');
});

test('a mount point made before a later one fails to be made is removed again', { skip: process.platform !== 'linux' }, async (t) => {
  const main = path.join(tmp('gia-main-'), 'Main');
  fs.mkdirSync(path.join(main, 'Assets', 'A'), { recursive: true });
  fs.mkdirSync(path.join(main, 'Assets', 'B', 'C'), { recursive: true });
  const h = harness(t, { assets: { source: main, folders: ['Assets/A', 'Assets/B/C'] } });
  fs.mkdirSync(path.join(h.proj, 'Assets'), { recursive: true });
  fs.writeFileSync(path.join(h.proj, 'Assets', 'B'), 'a file where a folder must go');
  const r = await runTests(h, 'ga4', ['-quit']);
  assert.equal(r.ok, false);
  assert.match(r.reason, /could not mount the gitignored assets/);
  assert.equal(fs.existsSync(path.join(h.proj, 'Assets', 'A')), false, 'the first mount point does not leak');
});

test('a listed gitignored folder is bound writable from a layer of the run, so Unity can rewrite .meta files and the main checkout is out of reach', { skip: process.platform !== 'linux' }, async (t) => {
  const main = path.join(tmp('gia-main-rw-'), 'Main');
  fs.mkdirSync(path.join(main, 'Assets', 'Protofactor'), { recursive: true });
  fs.writeFileSync(path.join(main, 'Assets', 'Protofactor', 'a.fbx.meta'), 'guid: 1\n');
  const h = harness(t, { assets: { source: main, folders: ['Assets/Protofactor'] } });
  const argvLog = path.join(h.home, 'bwrap-argv.txt');
  fs.writeFileSync(path.join(h.home, 'bwrap'),
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvLog}"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`,
    { mode: 0o755 });
  const r = await runTests(h, 'ga-rw', ['-quit']);
  assert.equal(r.ok, true, JSON.stringify(r));
  const argv = fs.readFileSync(argvLog, 'utf8').trim().split('\n');
  const i = argv.lastIndexOf(path.join(h.proj, 'Assets', 'Protofactor'));
  assert.equal(argv[i - 2], '--bind', argv.join(' '));
  assert.match(argv[i - 1], /\/unity-private-assets\/\w+\/0\/mnt$/);
  assert.deepEqual(argv.filter((a) => a.startsWith(main)), [], 'nothing of the main checkout is bound');
});

function multiCloneHarness(t, { unityScript, gitignoredAssets, unityProcesses, maxConcurrent }) {
  const home = tmp('md-unity-multi-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (gitignoredAssets) useOverlayTools(t, home);
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, unityScript ?? '#!/bin/sh\nsleep 0.4\nexit 0\n', { mode: 0o755 });
  const notes = [];
  const logs = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: (id) => ({ unity: true, cwd: ws, extraDirs: [] }),
    notify: (id, subject, body) => notes.push({ id, subject, body }),
    log: (e) => logs.push(e),
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    maxConcurrent: maxConcurrent ?? (() => 2),
    agentCooldownSec: () => 0,
    unityProcesses: unityProcesses ?? (() => []),
    gitignoredAssets,
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} })
  }));
  const request = (agentId, name, body) => {
    const q = path.join(hive, 'agents', agentId, 'unity-requests');
    fs.mkdirSync(q, { recursive: true });
    const f = path.join(q, name);
    fs.writeFileSync(f, JSON.stringify(body));
    return f;
  };
  const preflightRequest = (name, body) => {
    const q = path.join(hive, 'unity-preflight', 'requests');
    fs.mkdirSync(q, { recursive: true });
    const f = path.join(q, name);
    fs.writeFileSync(f, JSON.stringify(body));
    return f;
  };
  return { logs, home, hive, ws, broker, notes, request, preflightRequest };
}

/** A Unity that runs until its project folder holds a file named release. */
const UNTIL_RELEASED = '#!/bin/sh\np=\nwhile [ $# -gt 0 ]; do [ "$1" = "-projectPath" ] && p="$2"; shift; done\nwhile [ ! -e "$p/release" ]; do sleep 0.02; done\nexit 0\n';
const release = (project) => fs.writeFileSync(path.join(project, 'release'), '');

/** Clones and the main checkout their art comes from, with room for three runs, each going until released. */
function sharedSourceHarness(t) {
  let main = null;
  let h = null;
  let projects = [];
  // Before the harness's own clean-up, which takes away the folders the runs watch.
  t.after(async () => { for (const p of projects) release(p); await until(() => h.broker.running.size === 0); });
  h = multiCloneHarness(t, {
    unityScript: UNTIL_RELEASED, maxConcurrent: () => 3,
    gitignoredAssets: (p) => (p === main ? null : { source: main, folders: ['Assets/Protofactor'] })
  });
  main = unityProject(path.join(h.ws, 'Main'));
  fs.mkdirSync(path.join(main, 'Assets', 'Protofactor'), { recursive: true });
  fs.writeFileSync(path.join(main, 'Assets', 'Protofactor', 'a.meta'), '1\n');
  const clone = (n) => unityProject(path.join(h.ws, `Clone${n}`));
  projects = [main, clone(1), clone(2), clone(3)];
  return { ...h, main, clones: projects.slice(1) };
}

test('clones mounting gitignored assets from the same source run at the same time, an agent run and a gate run alike', { skip: process.platform !== 'linux' }, async (t) => {
  const h = sharedSourceHarness(t);
  const [c1, c2, c3] = h.clones;
  const runs = [
    h.broker.handle('a1', h.request('a1', 'r1.json', { project: c1, args: ['-quit'] })),
    h.broker.handle('a2', h.request('a2', 'r2.json', { project: c2, args: ['-quit'] })),
    h.broker.handlePreflight(h.preflightRequest('pf1.json', { project: c3, args: ['-quit'] }))
  ];
  assert.equal(h.broker.activeRuns().length, 3, 'all three hold their project at once');
  for (const p of h.clones) release(p);
  for (const out of await Promise.all(runs)) assert.equal(out.result?.ok, true, JSON.stringify(out));
});

test('a run on the main checkout waits until the last clone run reading its art has ended', { skip: process.platform !== 'linux' }, async (t) => {
  const h = sharedSourceHarness(t);
  const [c1, c2] = h.clones;
  const run1 = h.broker.handle('a1', h.request('a1', 'r1.json', { project: c1, args: ['-quit'] }));
  const run2 = h.broker.handle('a2', h.request('a2', 'r2.json', { project: c2, args: ['-quit'] }));
  assert.equal(h.broker.activeRuns().length, 2);
  const mainReq = h.request('a3', 'm1.json', { project: h.main, args: ['-quit'] });
  assert.equal((await h.broker.handle('a3', mainReq)).status, 'deferred');

  release(c1);
  assert.equal((await run1).result?.ok, true);
  const still = await h.broker.handle('a3', mainReq);
  assert.equal(still.status, 'deferred', 'the first clone run to end must not give up the other one\'s hold');
  assert.match(still.reason, /a2\/r2/);

  release(c2);
  assert.equal((await run2).result?.ok, true);
  release(h.main);
  assert.equal((await h.broker.handle('a3', mainReq)).result?.ok, true);
});

test('a clone run does not join others on a source whose own run is queued, so that run gets its turn', { skip: process.platform !== 'linux' }, async (t) => {
  const h = sharedSourceHarness(t);
  const [c1, c2, c3] = h.clones;
  const run1 = h.broker.handle('a1', h.request('a1', 'r1.json', { project: c1, args: ['-quit'] }));
  const mainReq = h.request('a2', 'm1.json', { project: h.main, args: ['-quit'] });
  assert.equal((await h.broker.handle('a2', mainReq)).status, 'deferred');

  const later = h.request('a3', 'r3.json', { project: c2, args: ['-quit'] });
  const waiting = h.broker.handle('a3', later);
  assert.equal(h.broker.activeRuns().length, 1, 'a later clone run must not keep the source held past the queued main run');
  const out = await waiting;
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /queued/);
  const gate = h.broker.handlePreflight(h.preflightRequest('pf1.json', { project: c3, args: ['-quit'] }));
  assert.equal(h.broker.activeRuns().length, 2, 'a gate run still starts');

  fs.rmSync(mainReq);
  const joined = h.broker.handle('a3', later);
  assert.equal(h.broker.activeRuns().length, 3, 'a withdrawn main request holds nobody back');
  for (const p of h.clones) release(p);
  for (const o of await Promise.all([run1, gate, joined])) assert.equal(o.result?.ok, true, JSON.stringify(o));
});

test('a run on the main checkout and a run on a clone mounting from it are serialized in both directions', { skip: process.platform !== 'linux' }, async (t) => {
  const h = multiCloneHarness(t, {
    gitignoredAssets: (p) => ({ source: mainProj, folders: ['Assets/Protofactor'] })
  });
  const mainProj = unityProject(path.join(h.ws, 'Main'));
  fs.mkdirSync(path.join(mainProj, 'Assets', 'Protofactor'), { recursive: true });
  fs.writeFileSync(path.join(mainProj, 'Assets', 'Protofactor', 'a.meta'), '1\n');
  const clone1 = unityProject(path.join(h.ws, 'Clone1'));

  // Direction 1: clone holds mainProj as asset source -> direct run on mainProj defers.
  const runClone = h.broker.handle('a1', h.request('a1', 'c1.json', { project: clone1, args: ['-quit'] }));
  const reqMain = h.request('a2', 'm1.json', { project: mainProj, args: ['-quit'] });
  const defMain = await h.broker.handle('a2', reqMain);
  assert.equal(defMain.status, 'deferred', 'direct run on main must defer while clone mounts its assets');
  await runClone;
  const outMain = await h.broker.handle('a2', reqMain);
  assert.equal(outMain.status, 'done');
  assert.equal(outMain.result.ok, true, JSON.stringify(outMain.result));

  // Direction 2: direct run on mainProj -> clone mounting from mainProj defers.
  const runMain = h.broker.handle('a1', h.request('a1', 'm2.json', { project: mainProj, args: ['-quit'] }));
  const reqClone = h.request('a2', 'c2.json', { project: clone1, args: ['-quit'] });
  const defClone = await h.broker.handle('a2', reqClone);
  assert.equal(defClone.status, 'deferred', 'clone mounting main must defer while main itself runs');
  await runMain;
  const outClone = await h.broker.handle('a2', reqClone);
  assert.equal(outClone.status, 'done');
  assert.equal(outClone.result.ok, true, JSON.stringify(outClone.result));
});

test('a preflight beside an agent run on the same gitignored asset source preserves pre-existing empty mount dirs', { skip: process.platform !== 'linux' }, async (t) => {
  const main = path.join(tmp('gia-pf-main-'), 'Main');
  fs.mkdirSync(path.join(main, 'Assets', 'Protofactor'), { recursive: true });
  fs.writeFileSync(path.join(main, 'Assets', 'Protofactor', 'a.meta'), '1\n');
  const h = multiCloneHarness(t, {
    gitignoredAssets: () => ({ source: main, folders: ['Assets/Protofactor'] })
  });
  const clone1 = unityProject(path.join(h.ws, 'Clone1'));
  const clone2 = unityProject(path.join(h.ws, 'Clone2'));
  fs.mkdirSync(path.join(clone2, 'Assets', 'Protofactor'), { recursive: true });

  const run1 = h.broker.handle('a1', h.request('a1', 'r1.json', { project: clone1, args: ['-quit'] }));
  const pfReq = h.preflightRequest('pf1.json', { project: clone2, args: ['-quit'] });
  const pf = h.broker.handlePreflight(pfReq);
  assert.equal(h.broker.activeRuns().length, 2, 'the preflight starts beside the agent run');
  const [, outPf] = await Promise.all([run1, pf]);
  assert.equal(outPf.status, 'done');
  assert.equal(outPf.result.ok, true, JSON.stringify(outPf.result));
  assert.equal(fs.existsSync(path.join(clone2, 'Assets', 'Protofactor')), true, 'preflight must leave checkout-owned empty folder in place');
});

test('a queued gate request from an ended Camp leaves the project free for the current one', { skip: process.platform !== 'linux' }, async (t) => {
  const h = multiCloneHarness(t, {});
  const project = unityProject(path.join(h.ws, 'Tree'));
  const { newGateRequestId } = loadTs('src/main/gateRequests.ts');
  const staleId = 'gt-gate-1797958152441-x1qetp';
  const currentId = newGateRequestId(1797960643074);
  h.preflightRequest(`${staleId}.json`, { project, args: ['-quit'] });
  const currentReq = h.preflightRequest(`${currentId}.json`, { project, args: ['-quit'] });
  const resultOf = (id) => path.join(h.hive, 'unity-preflight', 'results', id, 'result.json');

  await h.broker.tick();
  assert.equal(fs.existsSync(currentReq), false, 'the current request is claimed by the first tick');
  await until(() => fs.existsSync(resultOf(currentId)));

  assert.equal(JSON.parse(fs.readFileSync(resultOf(currentId), 'utf8')).ok, true);
  const stale = JSON.parse(fs.readFileSync(resultOf(staleId), 'utf8'));
  assert.match(stale.reason, /merge gate that asked for this run ended/);
  assert.equal(h.logs.some((e) => e.kind === 'unity-preflight-start' && e.reqId === staleId), false, 'the stale request never starts');
});

// The gate runner itself files the request and clears its id, so both tests drive brokerEditModeRunner over the file
// queue into the broker and never call gateRequests.
const XML_UNITY = '#!/bin/sh\nfor a in "$@"; do [ "$p" = -testResults ] && echo "<test-run/>" > "$a"; p="$a"; done\nexit 0\n';

test("the gate runner's own queued request is kept and run by the tick", { skip: process.platform !== 'linux' }, async (t) => {
  const h = multiCloneHarness(t, { unityScript: XML_UNITY });
  const project = unityProject(path.join(h.ws, 'Tree'));
  const { brokerEditModeRunner, fileBrokerQueue } = loadTs('src/main/gtMergeSuite.ts');
  const queue = fileBrokerQueue(h.hive);
  let id;
  const clock = { now: () => 0, sleep: async () => { await h.broker.tick(); await until(() => queue.reported(id)); } };
  const run = brokerEditModeRunner(() => ({ ...queue, submit: (reqId, body) => { id = reqId; return queue.submit(reqId, body); } }), { clock });

  await run(project, path.join(h.home, 'out.xml'));

  assert.equal(h.logs.some((e) => e.kind === 'unity-preflight-start' && e.reqId === id), true);
});

test('every gate wait that ends without a result leaves its request for the tick to withdraw', { skip: process.platform !== 'linux' }, async (t) => {
  const h = multiCloneHarness(t, {});
  const project = unityProject(path.join(h.ws, 'Tree'));
  const { brokerEditModeRunner, fileBrokerQueue } = loadTs('src/main/gtMergeSuite.ts');
  const disk = fileBrokerQueue(h.hive);
  const CLAIM_WAIT_MS = 10;
  const RESULT_WAIT_MS = 10;
  const PAST_EITHER_WAIT_MS = 20;
  const boom = () => { throw new Error('boom'); };
  const unreported = { reported: () => false };
  const claimed = { ...unreported, waiting: () => false };
  const failedRun = { reason: 'stalled', log: '', xml: false };
  const exits = [
    { name: 'cancelled before the claim', queue: unreported, aborted: true, error: /the gate was cancelled/ },
    { name: 'claim wait elapsed', queue: unreported, step: PAST_EITHER_WAIT_MS, error: /did not start it/ },
    { name: 'submit throws after filing', queue: { submit: async (id, body) => { await disk.submit(id, body); boom(); } }, error: /boom/ },
    { name: 'queue read throws', queue: { reported: boom }, error: /boom/ },
    { name: 'sleep throws', queue: unreported, sleep: boom, error: /boom/ },
    { name: 'result wait elapsed', queue: claimed, step: PAST_EITHER_WAIT_MS, error: /reported no result/ },
    { name: 'cancelled after the claim', queue: claimed, step: PAST_EITHER_WAIT_MS, aborted: true, error: /the gate was cancelled/ },
    { name: 'failed run with no results', queue: { reported: () => true, collect: async () => failedRun }, error: /failed: stalled/ },
    { name: 'collect throws', queue: { reported: () => true, collect: boom }, error: /boom/ }
  ];
  for (const exit of exits) {
    let id;
    let now = 0;
    const queue = {
      ...disk,
      // The file stays queued, so only the broker's tick can take it out.
      withdraw: async () => true,
      ...exit.queue
    };
    const submit = queue.submit;
    queue.submit = (reqId, body) => { id = reqId; return submit(reqId, body); };
    const sleep = async () => { now += exit.step ?? 0; exit.sleep?.(); };
    const run = brokerEditModeRunner(() => queue, {
      claimWaitMs: CLAIM_WAIT_MS, resultWaitMs: RESULT_WAIT_MS, cancelSettleMs: 0, clock: { now: () => now, sleep }
    });
    const signal = exit.aborted ? AbortSignal.abort() : undefined;

    await assert.rejects(run(project, path.join(h.home, 'out.xml'), signal), exit.error, exit.name);
    assert.equal(disk.waiting(id), true, `${exit.name}: still queued before the tick`);
    await h.broker.tick();

    const resultFile = path.join(h.hive, 'unity-preflight', 'results', id, 'result.json');
    await until(() => fs.existsSync(resultFile));
    assert.match(JSON.parse(fs.readFileSync(resultFile, 'utf8')).reason ?? '', /merge gate that asked for this run ended/, exit.name);
    assert.equal(h.logs.some((e) => e.kind === 'unity-preflight-start' && e.reqId === id), false, exit.name);
  }
});

test('a tick gives the last free slot to the queued merge-gate preflight before an agent run', { skip: process.platform !== 'linux' }, async (t) => {
  const main = path.join(tmp('gia-pf-first-'), 'Main');
  fs.mkdirSync(path.join(main, 'Assets', 'Protofactor'), { recursive: true });
  fs.writeFileSync(path.join(main, 'Assets', 'Protofactor', 'a.meta'), '1\n');
  const h = multiCloneHarness(t, { maxConcurrent: () => 1, gitignoredAssets: () => ({ source: main, folders: ['Assets/Protofactor'] }) });
  const clone1 = unityProject(path.join(h.ws, 'Clone1'));
  const clone2 = unityProject(path.join(h.ws, 'Clone2'));
  const agentReq = h.request('a1', 'r1.json', { project: clone1, args: ['-quit'] });
  const { newGateRequestId } = loadTs('src/main/gateRequests.ts');
  const pfReq = h.preflightRequest(`${newGateRequestId(1)}.json`, { project: clone2, args: ['-quit'] });

  await h.broker.tick();
  assert.equal(fs.existsSync(pfReq), false, 'the gate preflight claims the slot first');
  assert.equal(fs.existsSync(agentReq), true, 'the agent run waits for the gate run');
  await until(() => h.broker.running.size === 0);
});

test('a preflight reading a gitignored asset source makes an agent run on that source wait until it ends (card 2349)', { skip: process.platform !== 'linux' }, async (t) => {
  const h = sharedSourceHarness(t);
  const pf = h.broker.handlePreflight(h.preflightRequest('pf1.json', { project: h.clones[0], args: ['-quit'] }));
  const req = h.request('a1', 'm1.json', { project: h.main, args: ['-quit'] });
  const deferred = await h.broker.handle('a1', req);
  assert.equal(deferred.status, 'deferred', 'an agent run on main must defer while the preflight reads its art');
  assert.match(deferred.reason, /unity-preflight\/pf1/);
  assert.equal(fs.existsSync(req), true, 'deferred request stays in queue');
  release(h.clones[0]);
  assert.equal((await pf).status, 'done');

  release(h.main);
  const out = await h.broker.handle('a1', req);
  assert.equal(out.result?.ok, true, JSON.stringify(out));
});

test('a clone run mounting from a source checkout that a Unity editor has open waits with a notice (card 2347)', { skip: process.platform !== 'linux' }, async (t) => {
  const main = path.join(tmp('gia-src-open-'), 'Main');
  fs.mkdirSync(path.join(main, 'Assets', 'Protofactor'), { recursive: true });
  fs.writeFileSync(path.join(main, 'Assets', 'Protofactor', 'a.meta'), '1\n');
  fs.mkdirSync(path.join(main, 'Temp'), { recursive: true });
  fs.writeFileSync(path.join(main, 'Temp', 'UnityLockfile'), '');
  // This process stands in for the editor: it really has the source's lock open.
  const held = fs.openSync(path.join(main, 'Temp', 'UnityLockfile'), 'r+');
  let procs = [{ pid: process.pid }];
  const h = multiCloneHarness(t, {
    gitignoredAssets: () => ({ source: main, folders: ['Assets/Protofactor'] }),
    unityProcesses: () => procs
  });
  const clone = unityProject(path.join(h.ws, 'Clone1'));
  const req = h.request('a1', 'r1.json', { project: clone, args: ['-quit'] });

  // A live Unity holds the source's lock: the source is open in an editor.
  const lockWait = await h.broker.handle('a1', req);
  assert.equal(lockWait.status, 'deferred', JSON.stringify(lockWait));
  assert.match(lockWait.reason, /UnityLockfile/);
  assert.equal(fs.existsSync(req), true, 'deferred request stays in queue');
  assert.equal(fs.existsSync(path.join(clone, 'Assets', 'Protofactor')), false, 'no mount point made while waiting');
  assert.equal(h.notes.length, 1, 'the agent is told once why it waits');
  assert.match(h.notes[0].body, /UnityLockfile/);

  // An editor with the source open, lock file or not.
  fs.closeSync(held);
  fs.rmSync(path.join(main, 'Temp', 'UnityLockfile'));
  procs = [{ pid: 4243, projectPath: fs.realpathSync(main) }];
  const editorWait = await h.broker.handle('a1', req);
  assert.equal(editorWait.status, 'deferred', JSON.stringify(editorWait));
  assert.match(editorWait.reason, /pid 4243/);

  procs = [];
  const out = await h.broker.handle('a1', req);
  assert.equal(out.status, 'done', 'the run starts once the editor closes the source');
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
});

test('makeMountPoints: a mkdir that fails after making a parent leaves no folder the call made (card 2348)', (t) => {
  const { makeMountPoints } = loadTs('src/main/unityBroker.ts');
  const root = tmp('mmp-partial-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // The parent is new; the leaf name is longer than NAME_MAX, so mkdir makes the parent and then fails.
  const dst = path.join(root, 'Assets', 'New', 'x'.repeat(300));
  assert.throws(() => makeMountPoints([{ src: '/unused', dst }]), /ENAMETOOLONG/);
  assert.deepEqual(fs.readdirSync(root), [], 'no parent the failed call created is left behind');
});

// -nographics makes Unity run on a Null GPU device, so rendering tests fail (RenderTexture.Create failed). The broker
// runs Unity on a private display with the GPU already, so the flag is refused, not forwarded.
test('args: -nographics is refused with a reason that names the Null device, and never reaches Unity', () => {
  const r = buildUnityArgs(['-runTests', '-nographics'], '/hive/agents/a/unity-results/r1');
  assert.equal(r.ok, false);
  assert.match(r.reason, /-nographics/);
  assert.match(r.reason, /Null/);
  assert.match(r.reason, /private display/);
});

test('a -runTests request carrying -nographics is refused before Unity starts', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: '#!/bin/sh\ntouch "$MD_UNITY_OUT/ran"\nexit 0\n' });
  const r = await runTests(h, 'ng1', ['-runTests', '-nographics', '-quit']);
  assert.equal(r.ok, false);
  assert.match(r.reason, /Null/);
  assert.equal(fs.existsSync(path.join(h.home, 'ran')) || fs.existsSync(path.join(h.hive, 'agents', 'a1', 'unity-results', 'ng1', 'ran')), false, 'Unity ran');
});

test('the agent prompt no longer offers -nographics', () => {
  assert.doesNotMatch(unityPromptText('/q', '/r'), /-nographics/);
  assert.match(unityPromptText('/q', '/r'), /args: -runTests\/-quit/);
});

// PlayMode -runTests on com.unity.test-framework below 1.4 hangs silently (ChillSeekers, 1.1.33).
// The broker refuses it up front and points at the executeMethod PlayMode harness instead.
const { playModeRefusal } = loadTs('src/main/unityBroker.ts');
function projectWithFramework({ lock, manifest }) {
  const dir = tmp('pm-refusal-');
  fs.mkdirSync(path.join(dir, 'Packages'));
  if (lock !== undefined) {
    fs.writeFileSync(path.join(dir, 'Packages', 'packages-lock.json'), JSON.stringify({ dependencies: { 'com.unity.test-framework': { version: lock } } }));
  }
  if (manifest !== undefined) {
    fs.writeFileSync(path.join(dir, 'Packages', 'manifest.json'), JSON.stringify({ dependencies: { 'com.unity.test-framework': manifest } }));
  }
  return dir;
}
const PLAYMODE_RUN = ['-runTests', '-testPlatform', 'PlayMode', '-testResults', '/r/x.xml'];

test('PlayMode -runTests on test-framework 1.1.33 is refused, naming the executeMethod harness', () => {
  const p = projectWithFramework({ lock: '1.1.33' });
  const reason = playModeRefusal(PLAYMODE_RUN, p);
  assert.equal(typeof reason, 'string');
  assert.match(reason, /1\.4/);
  assert.match(reason, /1\.1\.33/);
  assert.match(reason, /executeMethod/);
  assert.match(reason, /PresentBoxPlayTests\.Run/);
});

test('PlayMode -runTests on test-framework 1.8.0 runs', () => {
  assert.equal(playModeRefusal(PLAYMODE_RUN, projectWithFramework({ lock: '1.8.0' })), null);
});

test('EditMode -runTests on test-framework 1.1.33 still runs', () => {
  const args = ['-runTests', '-testPlatform', 'EditMode', '-testResults', '/r/x.xml'];
  assert.equal(playModeRefusal(args, projectWithFramework({ lock: '1.1.33' })), null);
});

test('a PlayMode request with no -runTests (executeMethod harness) on 1.1.33 runs', () => {
  assert.equal(playModeRefusal(['-quit'], projectWithFramework({ lock: '1.1.33' })), null);
});

test('the manifest version is used when packages-lock.json is absent', () => {
  assert.match(playModeRefusal(PLAYMODE_RUN, projectWithFramework({ manifest: '1.1.33' })), /1\.1\.33/);
  assert.equal(playModeRefusal(PLAYMODE_RUN, projectWithFramework({ manifest: '1.4.0' })), null);
});

test('the lock file wins over a manifest range', () => {
  assert.equal(playModeRefusal(PLAYMODE_RUN, projectWithFramework({ lock: '1.5.2', manifest: '1.1.0' })), null);
});

test('the -testPlatform value is matched without regard to case', () => {
  const args = ['-runTests', '-testPlatform', 'playmode'];
  assert.match(playModeRefusal(args, projectWithFramework({ lock: '1.1.33' })), /executeMethod/);
});

test('no test-framework entry or no package files: the broker does not refuse', () => {
  assert.equal(playModeRefusal(PLAYMODE_RUN, projectWithFramework({})), null);
  assert.equal(playModeRefusal(PLAYMODE_RUN, tmp('pm-refusal-none-')), null);
});

// The request path itself (handle) refuses PlayMode -runTests on test-framework below 1.4,
// after buildUnityArgs and before the run is claimed: no Unity spawns and the reason is one line.
function pinFramework(proj, version) {
  fs.mkdirSync(path.join(proj, 'Packages'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'Packages', 'packages-lock.json'), JSON.stringify({ dependencies: { 'com.unity.test-framework': { version } } }));
}
const PLAYMODE_REQUEST_ARGS = ['-runTests', '-testPlatform', 'PlayMode', '-quit'];

test('handle() refuses a PlayMode -runTests request on test-framework 1.1.33 before Unity spawns', { skip: process.platform !== 'linux' }, async (t) => {
  const spawned = tmp('pm-handle-spawned-');
  t.after(() => fs.rmSync(spawned, { recursive: true, force: true }));
  const h = harness(t, { unityScript: `#!/bin/sh\ntouch "${spawned}/ran"\nexit 0\n` });
  pinFramework(h.proj, '1.1.33');
  const out = await h.broker.handle('a1', h.request('pm-old.json', { project: h.proj, args: PLAYMODE_REQUEST_ARGS }));
  assert.equal(out.result.ok, false, JSON.stringify(out.result));
  assert.match(out.result.reason, /1\.1\.33/);
  assert.match(out.result.reason, /executeMethod/);
  assert.doesNotMatch(out.result.reason, /\n/, 'the refusal is a single line');
  assert.equal(out.result.exitCode, null);
  assert.equal(out.result.logPath, null);
  assert.equal(fs.existsSync(path.join(spawned, 'ran')), false, 'no Unity was spawned');
  assert.equal(h.logs.some((e) => e.kind === 'unity-run-start'), false);
  assert.equal(fs.existsSync(path.join(h.queue, '.failed', 'pm-old.json')), true);
});

test('handle() runs the same PlayMode -runTests request on test-framework 1.4.0 (control)', { skip: process.platform !== 'linux' }, async (t) => {
  const h = runTestsResult(t, XML_HEAD + '<test-run id="2" testcasecount="2" result="Passed" total="2" passed="2" failed="0">');
  pinFramework(h.proj, '1.4.0');
  const r = await runTests(h, 'pm-new', PLAYMODE_REQUEST_ARGS);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.reason, undefined);
});

// Card 3987: the WWR merge gate gives up on a claimed EditMode run; the broker stops it so the slot frees at once.
test('cancelPreflight kills a running system run, frees its lock and reports it as cancelled', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: LOCKING_UNITY });
  const q = path.join(h.hive, 'unity-preflight', 'requests');
  fs.mkdirSync(q, { recursive: true });
  const f = path.join(q, 'gate1.json');
  fs.writeFileSync(f, JSON.stringify({ project: h.proj, args: ['-quit'], timeoutSec: 600 }));
  assert.equal(h.broker.cancelPreflight('gate1'), false, 'nothing runs yet');
  const started = Date.now();
  const run = h.broker.handlePreflight(f);
  const lock = path.join(h.proj, 'Temp', 'UnityLockfile');
  while (!fs.existsSync(lock) && Date.now() - started < 10000) await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.broker.cancelPreflight('other'), false, 'another request id cancels nothing');
  assert.equal(h.broker.cancelPreflight('gate1'), true);
  const out = await run;
  assert.equal(out.result.ok, false);
  assert.match(out.result.reason, /^cancelled by its requester/);
  assert.ok(Date.now() - started < 10000, 'the group died on the cancel, well before the sleeps or the timeout');
  assert.equal(fs.existsSync(lock), false, 'the lock file the killed Unity left is gone');
  assert.equal(h.broker.cancelPreflight('gate1'), false, 'a finished run has nothing to cancel');
});

// A worker worktree has no Library/PackageCache and the jail has no network, so Unity dies on packages.unity.com.
// The broker copies the main checkout's resolved entries in before launch, never over what the worktree has.
function packageCacheFixture(t) {
  const main = tmp('md-pkgcache-main-');
  t.after(() => fs.rmSync(main, { recursive: true, force: true }));
  fs.mkdirSync(path.join(main, 'Library', 'PackageCache', 'com.unity.2d.pixel-perfect@5.0.3'), { recursive: true });
  fs.writeFileSync(path.join(main, 'Library', 'PackageCache', 'com.unity.2d.pixel-perfect@5.0.3', 'package.json'), 'main\n');
  return main;
}
function lockPackages(proj) {
  fs.mkdirSync(path.join(proj, 'Packages'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'Packages', 'packages-lock.json'), JSON.stringify({ dependencies: { 'com.unity.2d.pixel-perfect': { version: '5.0.3', source: 'registry' } } }));
}
const SEEN_SCRIPT = '#!/bin/sh\nif [ -f "$4/Library/PackageCache/com.unity.2d.pixel-perfect@5.0.3/package.json" ]; then echo seeded > "$MD_UNITY_OUT/seen.txt"; else echo missing > "$MD_UNITY_OUT/seen.txt"; fi\nexit 0\n';

test('a run seeds the worktree missing Library/PackageCache from the main checkout before Unity launches', { skip: process.platform !== 'linux' }, async (t) => {
  const main = packageCacheFixture(t);
  const h = harness(t, { packageCacheSource: main, unityScript: SEEN_SCRIPT });
  lockPackages(h.proj);
  const out = await h.broker.handle('a1', h.request('seed.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  const seen = fs.readFileSync(path.join(h.hive, 'agents', 'a1', 'unity-results', 'seed', 'seen.txt'), 'utf8').trim();
  assert.equal(seen, 'seeded', 'the cache entry is in the worktree when Unity starts');
});

test('production path: a git worktree with no config entry is seeded from its main checkout', { skip: process.platform !== 'linux' }, async (t) => {
  const main = packageCacheFixture(t);
  const sh = (cwd, ...a) => require('node:child_process').execFileSync('git', a, { cwd, stdio: 'pipe' });
  sh(main, 'init', '-q'); sh(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  const h = harness(t, { unityScript: SEEN_SCRIPT });
  fs.rmSync(h.proj, { recursive: true, force: true });
  sh(main, 'worktree', 'add', '-q', '--detach', h.proj);
  unityProject(h.proj);
  lockPackages(h.proj);
  const out = await h.broker.handle('a1', h.request('wt.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  const rd = path.join(h.hive, 'agents', 'a1', 'unity-results', 'wt');
  assert.ok(fs.existsSync(path.join(rd, 'seen.txt')), JSON.stringify(out) + fs.readdirSync(rd));
  assert.equal(fs.readFileSync(path.join(h.hive, 'agents', 'a1', 'unity-results', 'wt', 'seen.txt'), 'utf8').trim(), 'seeded');
});

test('production path: with no packageCacheSource dep the gitignored-assets source seeds a plain checkout', { skip: process.platform !== 'linux' }, async (t) => {
  const main = packageCacheFixture(t);
  const h = harness(t, { unityScript: SEEN_SCRIPT, assets: { source: main, folders: [] } });
  lockPackages(h.proj);
  const out = await h.broker.handle('a1', h.request('fb.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  assert.equal(fs.readFileSync(path.join(h.hive, 'agents', 'a1', 'unity-results', 'fb', 'seen.txt'), 'utf8').trim(), 'seeded');
});

test('a run never overwrites a PackageCache entry the worktree already has', { skip: process.platform !== 'linux' }, async (t) => {
  const main = packageCacheFixture(t);
  const h = harness(t, { packageCacheSource: main });
  lockPackages(h.proj);
  const own = path.join(h.proj, 'Library', 'PackageCache', 'com.unity.2d.pixel-perfect@5.0.3');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'package.json'), 'worktree\n');
  const out = await h.broker.handle('a1', h.request('keep.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  assert.equal(fs.readFileSync(path.join(own, 'package.json'), 'utf8'), 'worktree\n');
});

// The symlink checks run before the copy; an agent can swap a link in while it runs, so the copy itself is jailed.
test('the seed copy runs in bwrap with only the worktree writable', { skip: process.platform !== 'linux' }, async (t) => {
  const main = packageCacheFixture(t);
  const h = harness(t, { packageCacheSource: main, unityScript: SEEN_SCRIPT });
  lockPackages(h.proj);
  const argLog = path.join(h.home, 'bwrap-calls');
  fs.writeFileSync(path.join(h.home, 'bwrap'), `#!/bin/sh\nprintf '%s\\n' "$@" '=====' >> '${argLog}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  const out = await h.broker.handle('a1', h.request('jail.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  const calls = fs.readFileSync(argLog, 'utf8').split('=====\n').map((c) => c.split('\n').filter(Boolean));
  const seed = calls.find((c) => c.some((a) => a.includes('--reflink=auto')));
  assert.ok(seed, 'the seed copy went through bwrap: ' + JSON.stringify(calls));
  const pre = seed.slice(0, seed.indexOf('--'));
  assert.deepEqual(pre.slice(pre.indexOf('--ro-bind'), pre.indexOf('--ro-bind') + 3), ['--ro-bind', '/', '/']);
  const binds = pre.flatMap((a, i) => (a === '--bind' ? [pre[i + 1]] : []));
  assert.deepEqual(binds, [h.proj], 'only the worktree is writable');
  assert.equal(fs.readFileSync(path.join(h.hive, 'agents', 'a1', 'unity-results', 'jail', 'seen.txt'), 'utf8').trim(), 'seeded');
});

test('seeding time does not count against the run clock in owner.json', { skip: process.platform !== 'linux' }, async (t) => {
  const main = packageCacheFixture(t);
  const h = harness(t, { packageCacheSource: main, unityScript: '#!/bin/sh\ncp "$MD_UNITY_OUT/owner.json" "$MD_UNITY_OUT/owner-at-launch.json"\nexit 0\n' });
  lockPackages(h.proj);
  const SEED_DELAY_SEC = 1;
  fs.writeFileSync(path.join(h.home, 'bwrap'), `#!/bin/sh\ncase "$*" in *--reflink=auto*) sleep ${SEED_DELAY_SEC};; esac\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  const before = Date.now();
  const out = await h.broker.handle('a1', h.request('clock.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  const owner = JSON.parse(fs.readFileSync(path.join(h.hive, 'agents', 'a1', 'unity-results', 'clock', 'owner-at-launch.json'), 'utf8'));
  assert.ok(owner.startedMs >= before + SEED_DELAY_SEC * 1000, `startedMs ${owner.startedMs - before}ms after the request, seeding took ${SEED_DELAY_SEC}s`);
});

test('a source with no PackageCache leaves the run alone', { skip: process.platform !== 'linux' }, async (t) => {
  const empty = tmp('md-pkgcache-empty-');
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const h = harness(t, { packageCacheSource: empty });
  lockPackages(h.proj);
  const out = await h.broker.handle('a1', h.request('none.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  assert.equal(fs.existsSync(path.join(h.proj, 'Library', 'PackageCache')), false);
});

test('production path: with no source dep and no git or assets source the run still launches unseeded', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t, { unityScript: SEEN_SCRIPT });
  lockPackages(h.proj);
  const out = await h.broker.handle('a1', h.request('nosrc.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  assert.equal(fs.readFileSync(path.join(h.hive, 'agents', 'a1', 'unity-results', 'nosrc', 'seen.txt'), 'utf8').trim(), 'missing');
});

test('a worktree Library/PackageCache that is a symlink is not seeded through', { skip: process.platform !== 'linux' }, async (t) => {
  const main = packageCacheFixture(t);
  const outside = tmp('md-pkgcache-outside-');
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const h = harness(t, { packageCacheSource: main });
  lockPackages(h.proj);
  fs.mkdirSync(path.join(h.proj, 'Library'), { recursive: true });
  fs.symlinkSync(outside, path.join(h.proj, 'Library', 'PackageCache'));
  const out = await h.broker.handle('a1', h.request('link.json', { project: h.proj, args: ['-quit'] }));
  assert.equal(out.status, 'done');
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written outside the worktree');
});

test('a failing copy leaves no half package for later runs to skip', { skip: process.platform !== 'linux' }, async (t) => {
  const main = packageCacheFixture(t);
  const bin = tmp('md-pkgcache-bin-');
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  // a cp that writes part of the package and then dies
  fs.writeFileSync(path.join(bin, 'cp'), '#!/bin/sh\nfor last; do :; done\nmkdir -p "$last"; echo half > "$last/package.json"; exit 1\n', { mode: 0o755 });
  const h = harness(t, { packageCacheSource: main });
  lockPackages(h.proj);
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  try { await h.broker.handle('a1', h.request('half.json', { project: h.proj, args: ['-quit'] })); } finally { process.env.PATH = oldPath; }
  const cache = path.join(h.proj, 'Library', 'PackageCache');
  assert.deepEqual(fs.existsSync(cache) ? fs.readdirSync(cache) : [], [], 'no partial entry or temp folder remains');
});

test('a freed slot goes to the oldest queued request across agents, not the agent or file that sorts first', { skip: process.platform !== 'linux' }, async (t) => {
  const h = multiCloneHarness(t, {});
  const now = Date.now() / 1000;
  const age = (f, sec) => { fs.utimesSync(f, now - sec, now - sec); return f; };
  const newest = age(h.request('a1', 'a.json', { project: unityProject(path.join(h.ws, 'Clone1')), args: ['-quit'] }), 0);
  const middle = age(h.request('a1', 'z.json', { project: unityProject(path.join(h.ws, 'Clone2')), args: ['-quit'] }), 60);
  const oldest = age(h.request('z9', 'b.json', { project: unityProject(path.join(h.ws, 'Clone3')), args: ['-quit'] }), 120);

  await h.broker.tick();
  assert.equal(fs.existsSync(oldest), false, 'the oldest request, from the agent that sorts last, takes a slot');
  assert.equal(fs.existsSync(middle), false, 'the next oldest takes the other slot, though its file name sorts after the newest');
  assert.equal(fs.existsSync(newest), true, 'the newest request waits for a slot');

  await until(async () => { await h.broker.tick(); return !fs.existsSync(newest); });
  await until(() => h.broker.running.size === 0);
});

test('earlyoom: a killed run with no tests is requeued once, then reports the guard whatever it exited with', LINUX, async (t) => {
  const h = harness(t, { unityScript: unityScriptThat('exit 255'), journal: journalStub(OOM_LINE) });
  const file = h.request('build.json', { project: h.proj, args: ['-quit'] });
  const first = await h.broker.handle('a1', file);
  assert.deepEqual(first, { status: 'deferred', reason: 'killed by earlyoom (low memory), retry queued' });
  assert.ok(fs.existsSync(file), 'the request is back in the queue');
  assert.match(h.notes.at(-1).body, /do not resubmit/);
  const second = await h.broker.handle('a1', file);
  assert.equal(second.status, 'done', JSON.stringify(second));
  assert.match(second.result.reason, OOM_REASON);
  assert.equal(second.result.exitCode, 255);
  assert.equal(path.basename(path.dirname(second.resultPath)), 'build', 'the retry reports where the first run would have');
  assert.ok(fs.existsSync(`${path.dirname(second.resultPath)}-earlyoom/unity.log`), 'the killed run keeps its log');
});

test('earlyoom: a killed merge check is requeued once and its result lands where the requester looks', LINUX, async (t) => {
  const h = harness(t, { unityScript: unityScriptThat('exit 137'), journal: journalStub(OOM_LINE) });
  const requests = path.join(h.hive, 'unity-preflight', 'requests');
  fs.mkdirSync(requests, { recursive: true });
  const file = path.join(requests, 'pf.json');
  fs.writeFileSync(file, JSON.stringify({ project: h.proj, args: ['-quit'], executeMethod: 'ReleaseCompileCheck.Run' }));
  const first = await h.broker.handlePreflight(file);
  assert.equal(first.status, 'deferred', JSON.stringify(first));
  assert.ok(fs.existsSync(file));
  const resultPath = path.join(h.hive, 'unity-preflight', 'results', 'pf', 'result.json');
  assert.equal(fs.existsSync(resultPath), false, 'no failed check is reported for the first kill');
  await h.broker.handlePreflight(file);
  assert.match(JSON.parse(fs.readFileSync(resultPath, 'utf8')).reason, OOM_REASON);
});

test('earlyoom: a test run that finished and reported failures is not blamed on a kill', LINUX, async (t) => {
  const j = journalStub(OOM_LINE);
  const h = harness(t, { unityScript: unityScriptThat('echo "Test run completed. Exiting with code 2 (Failed)." >> "$LOG"; exit 2').replace('\n', '\nLOG="$6"\n'), journal: j });
  const r = await runTests(h, 'f2', RUN_ARGS);
  assert.doesNotMatch(r.reason, /earlyoom/);
  assert.deepEqual(j.calls, []);
});

test('earlyoom: a run killed while no Camp was watching is requeued at boot, not reported as interrupted', LINUX, async (t) => {
  const h = harness(t, { journal: journalStub(OOM_LINE) });
  const file = h.request('gone.json', { project: h.proj, args: ['-quit'] });
  const running = path.join(h.queue, '.running');
  const results = path.join(h.hive, 'agents', 'a1', 'unity-results', 'gone');
  fs.mkdirSync(running);
  fs.mkdirSync(results, { recursive: true });
  fs.renameSync(file, path.join(running, 'gone.json'));
  fs.writeFileSync(path.join(results, 'owner.json'), JSON.stringify({ startedMs: Date.now(), timeoutSec: 60, project: fs.realpathSync(h.proj), unityPids: [88123] }));
  await h.broker.tick();
  assert.ok(h.logs.some((e) => e.kind === 'unity-earlyoom-retry' && e.reqId === 'gone'), JSON.stringify(h.logs));
  assert.ok(fs.existsSync(`${results}-earlyoom/owner.json`));
});
