'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnHeld } = require('../test-support/held-child.cjs');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ui-screenshot');
const MAIN_ENTRY = path.join(ROOT, 'out', 'main', 'index.js');
const ELECTRON_BIN = path.join(ROOT, 'node_modules', '.bin', 'electron');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const REAL_CAPTURE_TIMEOUT_MS = 10 * 60 * 1000;
const FAKE_ELECTRON_EXIT = 3;
const FIXTURE_GIT_ARGS = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];

function captureSkipReason() {
  if (!fs.existsSync(MAIN_ENTRY)) {
    return 'out/main/index.js not built (run npm run build first)';
  }
  if (!fs.existsSync(ELECTRON_BIN)) {
    return 'node_modules/.bin/electron not installed';
  }
  return false;
}

function screenshotEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  delete env.HIVE_ROOT;
  return env;
}

// Runs the script and reports its exit status and stderr without throwing.
function runScreenshot(args) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    env: screenshotEnv(),
    encoding: 'utf8',
    timeout: REAL_CAPTURE_TIMEOUT_MS,
  });
  return { status: res.status, stderr: res.stderr || '' };
}

// A throwaway git checkout shaped like the app: src/ under git, a build script that
// counts its runs, and a fake electron that exits non-zero so a run that reaches
// capture is visible without launching a real window.
function makeFixtureApp(root) {
  const app = path.join(root, 'app');
  fs.mkdirSync(path.join(app, 'src'), { recursive: true });
  fs.writeFileSync(path.join(app, 'src', 'a.txt'), 'one\n');
  fs.writeFileSync(
    path.join(app, 'package.json'),
    JSON.stringify({ name: 'fixture', version: '0.0.0', private: true, scripts: { build: 'node build.cjs' } })
  );
  fs.writeFileSync(
    path.join(app, 'build.cjs'),
    "const fs = require('node:fs');\n" +
      "fs.mkdirSync('out/main', { recursive: true });\n" +
      "fs.writeFileSync('out/main/index.js', 'module.exports = {};\\n');\n" +
      "fs.appendFileSync('build-runs.log', 'built\\n');\n"
  );
  const bin = path.join(app, 'node_modules', '.bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'electron'), `#!/bin/sh\nexit ${FAKE_ELECTRON_EXIT}\n`, { mode: 0o755 });
  execFileSync('git', ['init', '-q'], { cwd: app });
  execFileSync('git', ['add', '-A'], { cwd: app });
  execFileSync('git', [...FIXTURE_GIT_ARGS, 'commit', '-qm', 'init'], { cwd: app });
  return app;
}

function buildRuns(app) {
  const log = path.join(app, 'build-runs.log');
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0;
}

test('scripts/ui-screenshot exists and is executable', () => {
  assert.ok(fs.existsSync(SCRIPT), 'scripts/ui-screenshot must exist');
  const st = fs.statSync(SCRIPT);
  assert.ok((st.mode & 0o111) !== 0, 'scripts/ui-screenshot must be executable');
});

test('a stale out/ is refused with --no-rebuild and nothing is captured', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-ui-shot-stale-'));
  try {
    const app = makeFixtureApp(root);
    fs.mkdirSync(path.join(app, 'out', 'main'), { recursive: true });
    fs.writeFileSync(path.join(app, 'out', 'main', 'index.js'), 'old build\n');
    const outDir = path.join(root, 'shots');

    const res = runScreenshot(['--app', app, '--out', outDir, '--view', 'main', '--no-rebuild']);

    assert.notEqual(res.status, 0, 'a stale build must not exit 0');
    assert.match(res.stderr, /stale/i, 'the refusal must say the build is stale');
    assert.equal(buildRuns(app), 0, '--no-rebuild must not run the build');
    assert.ok(!fs.existsSync(path.join(outDir, 'main.png')), 'no PNG may be written from a stale build');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a stale out/ is rebuilt before capture, and a matching stamp skips the rebuild', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-ui-shot-rebuild-'));
  try {
    const app = makeFixtureApp(root);
    fs.mkdirSync(path.join(app, 'out', 'main'), { recursive: true });
    fs.writeFileSync(path.join(app, 'out', 'main', 'index.js'), 'old build\n');
    const outDir = path.join(root, 'shots');
    const args = ['--app', app, '--out', outDir, '--view', 'main'];

    const first = runScreenshot(args);
    assert.equal(buildRuns(app), 1, 'a stale out/ must be rebuilt once');
    assert.match(first.stderr, new RegExp(`exited with ${FAKE_ELECTRON_EXIT}`), 'the rebuilt build must reach capture');

    const second = runScreenshot(args);
    assert.equal(buildRuns(app), 1, 'a build stamped with the current src/ must not be rebuilt');
    assert.match(second.stderr, new RegExp(`exited with ${FAKE_ELECTRON_EXIT}`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('uncommitted src/ edits make a stamped build stale again', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-ui-shot-dirty-'));
  try {
    const app = makeFixtureApp(root);
    const outDir = path.join(root, 'shots');
    const args = ['--app', app, '--out', outDir, '--view', 'main'];
    runScreenshot(args);
    assert.equal(buildRuns(app), 1);

    fs.writeFileSync(path.join(app, 'src', 'a.txt'), 'two\n');
    const refused = runScreenshot([...args, '--no-rebuild']);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /stale/i, 'dirty src/ must not be captured from the old stamp');

    runScreenshot(args);
    assert.equal(buildRuns(app), 2, 'dirty src/ must trigger a rebuild');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function captureWithFakeElectron(script, extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-ui-shot-fake-'));
  try {
    const app = makeFixtureApp(root);
    fs.writeFileSync(path.join(app, 'node_modules', '.bin', 'electron'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const res = spawnSync(process.execPath, [SCRIPT, '--app', app, '--out', path.join(root, 'shots'), '--view', 'main'], {
      cwd: ROOT,
      env: { ...screenshotEnv(), ...extraEnv },
      encoding: 'utf8',
      timeout: REAL_CAPTURE_TIMEOUT_MS,
    });
    return { status: res.status, stderr: res.stderr || '' };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// The app leaves a standup scan and CLI probes behind; they inherit Electron's output.
test('a process Electron leaves holding its output does not stall the capture', { skip: process.platform !== 'linux' }, () => {
  const res = captureWithFakeElectron('sleep 600 &\nexit 0');
  assert.equal(res.status, 0, res.stderr);
});

test('a failed capture names the last stage the child passed', () => {
  const res = captureWithFakeElectron("echo 'ui-screenshot stage: window loaded' >&2\nexit " + FAKE_ELECTRON_EXIT);
  assert.match(res.stderr, /exited with 3; last stage passed: window loaded/);
});

test('the capture does not hand the live hive to the test Camp', () => {
  const res = captureWithFakeElectron('echo "sock=${HIVE_SOCK:-none} agent=${AGENT_ID:-none}" >&2\nexit 3', { HIVE_SOCK: '/live.sock', AGENT_ID: 'live' });
  assert.match(res.stderr, /sock=none agent=none/);
});

test('a child the capture leaves running is killed before its temp dir is removed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-ui-shot-orphan-'));
  try {
    const app = makeFixtureApp(root);
    const cacheRecord = path.join(root, 'cache-dir.txt');
    const childMark = path.join(root, 'child-started.txt');
    // The fake electron leaves a detached grandchild behind, as the app's MCP probes do
    // (their own process group, so a group kill misses them). It recreates its cache
    // dir after the capture would have removed it, so a survivor shows as a leftover dir.
    fs.writeFileSync(
      path.join(app, 'node_modules', '.bin', 'electron'),
      '#!/bin/sh\n' +
        `printf '%s' "$XDG_CACHE_HOME" > '${cacheRecord}'\n` +
        "setsid sh -c 'touch \"$CHILD_MARK\"; sleep 1; mkdir -p \"$XDG_CACHE_HOME/uv\" && touch \"$XDG_CACHE_HOME/uv/late\"' </dev/null >/dev/null 2>&1 &\n" +
        'while [ ! -e "$CHILD_MARK" ]; do sleep 0.05; done\n' +
        `exit ${FAKE_ELECTRON_EXIT}\n`,
      { mode: 0o755 }
    );
    const res = spawnSync(process.execPath, [SCRIPT, '--app', app, '--out', path.join(root, 'shots'), '--view', 'main'], {
      cwd: ROOT,
      env: { ...screenshotEnv(), CHILD_MARK: childMark },
      encoding: 'utf8',
      timeout: REAL_CAPTURE_TIMEOUT_MS,
    });
    assert.notEqual(res.status, 0, 'the fake electron exits non-zero');
    assert.ok(fs.existsSync(childMark), 'the orphan must really have started, or the test proves nothing');

    spawnSync('sleep', ['2']);
    const cacheDir = fs.readFileSync(cacheRecord, 'utf8');
    assert.ok(!fs.existsSync(cacheDir), `the child outlived cleanup and recreated ${cacheDir}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function runMarkerPids(marker) {
  const pids = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (fs.readFileSync(path.join('/proc', entry, 'environ'), 'latin1').split('\0').includes(`CAMP_UI_SHOT_RUN=${marker}`)) pids.push(Number(entry));
    } catch { /* gone or not ours */ }
  }
  return pids;
}

test("a process that appears after the reap's first scan is killed too", { skip: process.platform !== 'linux' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-ui-shot-late-fork-'));
  const runRecord = path.join(root, 'run-marker.txt');
  try {
    const app = makeFixtureApp(root);
    const watchMark = path.join(root, 'watcher-started.txt');
    // The fake electron leaves a tagged sleeper P and an untagged watcher. The watcher waits
    // until the reap's first kill takes P, then execs into a tagged sleeper: a process that
    // shows only after the first scan, as a child forked between scan and kill does.
    fs.writeFileSync(
      path.join(app, 'node_modules', '.bin', 'electron'),
      '#!/bin/sh\n' +
        'printf "%s" "$CAMP_UI_SHOT_RUN" > "$RUN_RECORD"\n' +
        'setsid sleep 30 </dev/null >/dev/null 2>&1 &\n' +
        'P_PID=$!\n' +
        'export P_PID\n' +
        'LATE_RUN="$CAMP_UI_SHOT_RUN" env -u CAMP_UI_SHOT_RUN setsid sh -c \'touch "$WATCH_MARK"; ' +
        'while [ "$(cut -d" " -f3 /proc/$P_PID/stat 2>/dev/null)" = S ]; do sleep 0.005; done; ' +
        'exec env CAMP_UI_SHOT_RUN="$LATE_RUN" sleep 30\' </dev/null >/dev/null 2>&1 &\n' +
        'while [ ! -e "$WATCH_MARK" ]; do sleep 0.02; done\n' +
        'exit ' + FAKE_ELECTRON_EXIT + '\n',
      { mode: 0o755 }
    );
    const res = spawnSync(process.execPath, [SCRIPT, '--app', app, '--out', path.join(root, 'shots'), '--view', 'main'], {
      cwd: ROOT,
      env: { ...screenshotEnv(), RUN_RECORD: runRecord, WATCH_MARK: watchMark },
      encoding: 'utf8',
      timeout: REAL_CAPTURE_TIMEOUT_MS,
    });
    assert.ok(fs.existsSync(watchMark), 'the watcher must really have started, or the test proves nothing');
    assert.doesNotMatch(res.stderr || '', /still alive after SIGKILL/);
    assert.deepEqual(runMarkerPids(fs.readFileSync(runRecord, 'utf8')), []);
  } finally {
    if (fs.existsSync(runRecord)) {
      for (const pid of runMarkerPids(fs.readFileSync(runRecord, 'utf8'))) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scripts/ui-screenshot captures main and settings:Voice PNGs with no DISPLAY', { skip: captureSkipReason(), timeout: REAL_CAPTURE_TIMEOUT_MS }, () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-ui-shot-test-'));
  try {
    execFileSync(
      process.execPath,
      [SCRIPT, '--out', outDir, '--view', 'main', '--view', 'settings:Voice'],
      { cwd: ROOT, env: screenshotEnv(), encoding: 'utf8', timeout: REAL_CAPTURE_TIMEOUT_MS }
    );

    for (const file of ['main.png', 'settings-voice.png']) {
      const pngPath = path.join(outDir, file);
      assert.ok(fs.existsSync(pngPath), `expected ${file} to be written`);
      const buf = fs.readFileSync(pngPath);
      assert.ok(buf.length > 10_000, `expected ${file} to be non-empty (>10KB), got ${buf.length} bytes`);
      assert.deepEqual(buf.subarray(0, 8), PNG_MAGIC, `${file} must have a valid PNG header`);
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

// Without the fix the sleeper is never killed, so this limit is what ends the red run.
const REAP_TEST_TIMEOUT_MS = 30 * 1000;
// Electron's main process writes its process title over its environment, so /proc/<pid>/environ no longer holds the
// run marker and only the command line still names the run dir.
test('the reap kills a process whose command line, not its environment, names the run dir', { skip: process.platform !== 'linux', timeout: REAP_TEST_TIMEOUT_MS }, async (t) => {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-ui-shot-argv-'));
  const env = { ...process.env };
  delete env.CAMP_UI_SHOT_RUN;
  const child = spawnHeld({ script: 'process.stdout.write("up"); setInterval(() => {}, 1000)', args: ['--', `--user-data-dir=${path.join(run, 'userData')}`], env, stdio: ['pipe', 'ignore'] });
  t.after(() => {
    child.kill('SIGKILL');
    fs.rmSync(run, { recursive: true, force: true });
  });
  await once(child.stdout, 'data');
  const exited = once(child, 'exit');
  reapRunProcesses(run);
  assert.strictEqual((await exited)[1], 'SIGKILL');
});

// Card lo3leb: the reap's error names only processes it signaled. These drive reapRunProcesses with a scripted process table.
const { reapRunProcesses, APP_RENDERED_JS } = require(SCRIPT);

test('the capture waits for the app, not for the splash or the config placeholder', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8');
  assert.match(html, /<div id="root">\s*<div id="cth-splash">/, 'the shipped page fills #root before React does');
  const rendered = (splash, screen) => require('node:vm').runInNewContext(APP_RENDERED_JS, {
    document: { getElementById: (id) => (id === 'cth-splash' ? splash : { firstElementChild: splash || screen }) },
  });
  const splash = { children: ['mark', 'title', 'hint'] };
  assert.equal(rendered(splash, null), false, 'splash still up');
  assert.equal(rendered(null, { children: [] }), false, 'App draws one empty div until its config loads');
  assert.equal(rendered(null, { children: ['title bar'] }), true, 'the app is on screen');
});

function fakeIo(scans, { timeoutMs = 100 } = {}) {
  let t = 0;
  const kills = [];
  let i = 0;
  return {
    kills,
    io: {
      pids: () => scans[Math.min(i++, scans.length - 1)].slice(),
      kill: (pid) => kills.push(pid),
      now: () => t,
      pause: (ms) => { t += ms; },
      timeoutMs
    }
  };
}

test('reap: pids never signaled are absent from the error, and get one last signal instead', () => {
  // timeoutMs of 20 allows exactly one round: kill 10, pause 20, scan -> [10, 99]; the deadline passes with 99 never signaled.
  const { io, kills } = fakeIo([[10], [10, 99]], { timeoutMs: 20 });
  let message = '';
  try { reapRunProcesses('/run', io); } catch (err) { message = err.message; }
  assert.match(message, /still alive after SIGKILL: 10$/, message);
  assert.doesNotMatch(message, /99/);
  assert.deepEqual(kills, [10, 99], 'the unsignaled newcomer is signaled once at the end');
});

test('reap: a quiet table ends without an error', () => {
  const { io, kills } = fakeIo([[10], [], [], []]);
  reapRunProcesses('/run', io);
  assert.deepEqual(kills, [10]);
});

// Review send-back 1: under Electron, require.main is not the entry module, so a gate that tests it before
// CAMP_UI_SHOT_CHILD exported and never booted. A bogus appRoot proves the child path runs without a build.
const CHILD_BOOT_WAIT_MS = 60 * 1000;

test('child mode under Electron reaches runElectronChild', { skip: fs.existsSync(ELECTRON_BIN) ? false : 'node_modules/.bin/electron not installed', timeout: CHILD_BOOT_WAIT_MS + 10 * 1000 }, async () => {
  const bogus = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-ui-shot-child-'));
  const env = screenshotEnv();
  env.CAMP_UI_SHOT_CHILD = '1';
  env.CAMP_UI_SHOT_OPTS = JSON.stringify({ appRoot: bogus, outDir: bogus, views: ['main'], width: 800, height: 600, waitMs: 0 });
  const args = ['--ozone-platform=headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', `--user-data-dir=${path.join(bogus, 'user-data')}`, SCRIPT];
  const child = require('node:child_process').spawn(ELECTRON_BIN, args, { cwd: bogus, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const expected = path.join(bogus, 'out', 'main', 'index.js');
  try {
    // Electron stays up after a load error, so the test reads output until the error shows, then kills the group.
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, CHILD_BOOT_WAIT_MS);
      const onData = (chunk) => {
        output += chunk;
        if (output.includes(expected) && output.includes('runElectronChild')) { clearTimeout(timer); resolve(); }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('exit', () => { clearTimeout(timer); resolve(); });
    });
  } finally {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    fs.rmSync(bogus, { recursive: true, force: true });
  }
  assert.ok(output.includes(`Cannot find module '${expected}'`), `expected the child to try loading ${expected}; output:\n${output}`);
  assert.match(output, /at runElectronChild /);
});

// Child mode against a stand-in Electron whose clock jumps CLOCK_STEP_MS on every read, so a
// startup that is slow by the clock costs no real time. The window arrives late and the app renders later.
const CLOCK_STEP_MS = 20000;
const SLOW_STARTUP_PRELOAD = `
const Module = require('node:module');
let now = 0;
Date.now = () => (now += ${CLOCK_STEP_MS});
let polls = 0;
class BrowserWindow {
  constructor() {
    this.webContents = {
      isLoading: () => false,
      executeJavaScript: async (js) => (js.includes('cth-splash') ? ++polls > 2 : undefined),
      capturePage: async () => ({ toPNG: () => Buffer.from('png') }),
    };
  }
  isDestroyed() { return false; }
}
const app = { whenReady: async () => {}, exit: (code) => process.exit(code) };
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  return request === 'electron' ? { app, BrowserWindow } : origLoad.call(this, request, ...rest);
};
`;

test('a window and a render that arrive late are still captured: --timeout is the only limit', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-shot-slow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const preload = path.join(root, 'preload.cjs');
  fs.writeFileSync(preload, SLOW_STARTUP_PRELOAD);
  fs.mkdirSync(path.join(root, 'out', 'main'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'out', 'main', 'index.js'),
    "const { BrowserWindow } = require('electron');\nsetImmediate(() => new BrowserWindow());\n"
  );
  const outDir = path.join(root, 'shots');
  fs.mkdirSync(outDir);
  const res = spawnSync(process.execPath, ['-r', preload, SCRIPT], {
    env: {
      ...screenshotEnv(),
      CAMP_UI_SHOT_CHILD: '1',
      CAMP_UI_SHOT_OPTS: JSON.stringify({ appRoot: root, outDir, views: ['main'], waitMs: 1 }),
    },
    encoding: 'utf8',
    timeout: REAL_CAPTURE_TIMEOUT_MS,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /stage: app rendered/);
});
