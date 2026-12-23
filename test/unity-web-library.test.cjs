'use strict';
// WebGL builds share one warm Library per repo: the store's Library is renamed into the building worktree and back.

const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('../test-support/temp-dir.cjs');
const loadTs = require('../test-support/load-ts.cjs');

const { UnityBroker } = loadTs('src/main/unityBroker.ts');
const { isWebBuild, webLibraryStore, swapInWebLibrary, WEB_LIBRARY_PARKED, WEB_LIBRARY_MARKER } = loadTs('src/main/webLibrary.ts');

const WEB = { executeMethod: 'BuildScripts.BuildWebGLRelease' };
// Records which Library the run saw, and marks that Library as built in.
const UNITY = '#!/bin/sh\nif [ -f "$4/slow" ]; then sleep 1; fi\ncat "$4/Library/id" > "$MD_UNITY_OUT/saw" 2>/dev/null\nmkdir -p "$4/Library" && echo x >> "$4/Library/builds"\nexit 0\n';

function git(cwd, ...args) { execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' }); }

/** A repo with two worktrees, each with its own editor Library, and a broker whose scratch root holds the store. */
function harness(t) {
  const home = fs.realpathSync(makeTempDir(t, 'md-web-lib-'));
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const main = path.join(ws, 'Main');
  fs.mkdirSync(path.join(main, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(main, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  fs.writeFileSync(path.join(main, '.gitignore'), 'Library*\nslow\n');
  git(main, 'init', '-q'); git(main, 'add', '.');
  git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  const proj = {};
  for (const name of ['A', 'B']) {
    proj[name] = path.join(ws, name);
    git(main, 'worktree', 'add', '-q', '--detach', proj[name]);
    fs.mkdirSync(path.join(proj[name], 'Library'));
    fs.writeFileSync(path.join(proj[name], 'Library', 'id'), name + '-editor');
  }
  const queue = path.join(hive, 'agents', 'a1', 'unity-requests');
  fs.mkdirSync(queue, { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, UNITY, { mode: 0o755 });
  const scratch = path.join(home, 'scratch');
  const logs = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: (id) => (id === 'a1' ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: () => {},
    log: (e) => logs.push(e),
    editorRoot: () => path.join(home, 'Editor'),
    resultsRoot: () => scratch,
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    agentCooldownSec: () => 0,
    maxConcurrent: () => 2,
    unityProcesses: () => [],
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {}, watch: () => {} })
  }));
  let n = 0;
  const run = (project, body = {}) => {
    const f = path.join(queue, `r${++n}.json`);
    fs.writeFileSync(f, JSON.stringify({ project, args: ['-quit'], ...body }));
    return broker.handle('a1', f);
  };
  const saw = (out) => fs.readFileSync(path.join(path.dirname(out.resultPath), 'saw'), 'utf8').trim();
  const store = webLibraryStore(scratch, main);
  const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
  return { proj, run, saw, store, logs, read };
}

function settled(h, project) {
  assert.equal(fs.existsSync(path.join(project, WEB_LIBRARY_PARKED)), false, 'nothing left parked');
  assert.equal(fs.existsSync(path.join(project, WEB_LIBRARY_MARKER)), false, 'no swap recorded in the project');
  assert.equal(fs.existsSync(path.join(h.store, 'holder')), false, 'the store names no holder');
}

test('isWebBuild: a WebGL build method or -buildTarget WebGL, nothing else', () => {
  assert.equal(isWebBuild('BuildScripts.BuildWebGLRelease', []), true);
  assert.equal(isWebBuild(undefined, ['-quit', '-buildTarget', 'WebGL']), true);
  assert.equal(isWebBuild('Probe.Run', ['-buildTarget', 'StandaloneLinux64']), false);
  assert.equal(isWebBuild(undefined, ['-runTests', '-testPlatform', 'EditMode']), false);
});

test('worktrees of one repo build WebGL in one shared Library and keep their own', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t);
  const first = await h.run(h.proj.A, WEB);
  assert.equal(first.result.ok, true, first.result.reason);
  assert.equal(h.saw(first), 'A-editor', 'with no store yet the first build uses its own Library');
  assert.equal(h.read(h.store, 'Library', 'id'), 'A-editor', 'and that Library becomes the store');
  settled(h, h.proj.A);

  const second = await h.run(h.proj.B, WEB);
  assert.equal(second.result.ok, true, second.result.reason);
  assert.equal(h.saw(second), 'A-editor', 'another worktree builds in the warm store Library');
  assert.equal(h.read(h.store, 'Library', 'builds'), 'x\nx\n', 'the store kept both builds');
  assert.equal(h.read(h.proj.B, 'Library', 'id'), 'B-editor', 'the worktree has its own Library back');
  settled(h, h.proj.B);

  const editMode = await h.run(h.proj.B);
  assert.equal(h.saw(editMode), 'B-editor', 'a run that is not WebGL never touches the store');
  assert.equal(h.read(h.store, 'Library', 'builds'), 'x\nx\n');
  assert.ok(h.logs.some((e) => e.kind === 'unity-web-library-in' && e.project === h.proj.B));
});

test('a swap a crashed Camp left behind is undone before the next run in that worktree', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t);
  await h.run(h.proj.A, WEB);
  assert.equal(swapInWebLibrary(h.store, h.proj.B), null);
  assert.equal(h.read(h.proj.B, 'Library', 'id'), 'A-editor', 'the crash left the store Library in B');
  const out = await h.run(h.proj.B);
  assert.equal(h.saw(out), 'B-editor');
  assert.equal(h.read(h.store, 'Library', 'id'), 'A-editor');
  settled(h, h.proj.B);
});

test('a WebGL build waits while another worktree is building in the store Library', { skip: process.platform !== 'linux' }, async (t) => {
  const h = harness(t);
  await h.run(h.proj.A, WEB);
  fs.writeFileSync(path.join(h.proj.B, 'slow'), '');
  const running = h.run(h.proj.B, WEB);
  // Not a heavy method, so the store lock is what holds it.
  const waiting = await h.run(h.proj.A, { args: ['-quit', '-buildTarget', 'WebGL'] });
  assert.equal(waiting.status, 'deferred');
  assert.match(waiting.reason, /holds the shared WebGL Library/);
  const done = await running;
  assert.equal(h.saw(done), 'A-editor');
  settled(h, h.proj.B);
});
