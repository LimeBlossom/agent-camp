'use strict';

/** merge_preflight runs the Unity broker ReleaseCompileCheck.Run whenever the worktree declares
 *  scripts/check-release-compile.sh, whatever testCommand says, respecting the broker run cap
 *  and reporting the run's error lines. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { NO_CGROUPS } = require('../test-support/unity-broker-mem.cjs');
const { until } = require('../test-support/wait.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergePreflightAsync, mergePreflightInPlace, releaseCompileScript } = loadTs('src/main/mergePreflight.ts');
const { handleCampMcpCallAwaited } = loadTs('src/main/campTools.ts');
const { UnityBroker } = loadTs('src/main/unityBroker.ts');

const linuxOnly = { skip: process.platform !== 'linux' };

const git = (...a) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const put = (dir, rel, text, mode) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, mode ? { mode } : undefined);
};

/** Build a git repo + worktree (with optional scripts/check-release-compile.sh) and a UnityBroker
 *  whose stub Unity binary parses -logFile, records invocations, and runs `unityScript`. */
function rig(t, {
  hasScript = true,
  unityScript = 'printf "RELEASE_COMPILE: PASS (WebGL)\\n" >> "$LOG"; exit 0',
  maxConcurrent = 2,
  testCommand,
  symlinkedHive = false,
  strictBwrap = false,
  brokenBwrap = false,
  gitPackage = false,
  ignoredPlugin = false,
  heavyAssets = false,
  noBroker = false
} = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-pf-rc-')));
  const release = path.join(tmp, 'release');
  t.after(async () => {
    try { fs.writeFileSync(release, ''); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 80));
    rmTree(tmp);
  });

  const hiveReal = path.join(tmp, 'hive');
  const hive = symlinkedHive ? path.join(tmp, 'hive-link') : hiveReal;
  if (symlinkedHive) { fs.mkdirSync(hiveReal, { recursive: true }); fs.symlinkSync(hiveReal, hive); }
  const ws = path.join(tmp, 'ws');
  const repo = path.join(ws, 'repo');
  const wt = path.join(ws, 'wt');
  const g1 = path.join(ws, 'G1');
  fs.mkdirSync(path.join(hive, 'agents', 'a1', 'unity-requests'), { recursive: true });

  // Extra project G1 for run-cap contention tests.
  put(g1, 'ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 6000.3.11f1\n');

  git('init', '-q', '-b', 'main', repo);
  put(repo, 'a.txt', 'a\n');
  put(repo, 'ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 6000.3.11f1\n');
  if (hasScript) {
    put(repo, 'scripts/check-release-compile.sh', '#!/usr/bin/env bash\nexit 0\n', 0o755);
  }
  if (gitPackage) {
    put(repo, '.gitignore', 'Library/\n');
    put(repo, 'Packages/packages-lock.json', JSON.stringify({ dependencies: {
      'com.cysharp.unitask': { version: 'https://github.com/Cysharp/UniTask.git?path=src', depth: 0, source: 'git', dependencies: {}, hash: 'a9e27c03' },
      'com.unity.modules.ai': { version: '1.0.0', depth: 0, source: 'builtin', dependencies: {} }
    } }));
    // The host repo has already resolved the git package; the throwaway worktree starts with no Library.
    put(repo, 'Library/PackageCache/com.cysharp.unitask@ad5ed25e82a3/package.json', '{"name":"com.cysharp.unitask"}\n');
    put(repo, 'Library/PackageCache/com.unity.other@111111111111/package.json', '{}\n');
  }
  if (ignoredPlugin) put(repo, '.gitignore', 'Assets/Demigiant/\n');
  git('-C', repo, 'add', '.');
  git('-C', repo, 'commit', '-qm', 'base');
  // Present in the main checkout only: an ignored Asset Store plugin is never in the throwaway worktree.
  if (ignoredPlugin) put(repo, 'Assets/Demigiant/DOTween/DOTween.dll', 'dll');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  put(wt, 'Assets/Scripts/Player.cs', 'public class Player {}\n');
  put(wt, 'Assets/Scripts/Player.cs.meta', 'guid: 1\n');
  if (heavyAssets) {
    put(wt, 'Assets/Art/hero.png', 'png');
    put(wt, 'Assets/Sound/hit.wav', 'wav');
    put(wt, 'Assets/Scripts/Game.asmdef', '{"name":"Game"}\n');
    put(wt, 'Packages/manifest.json', '{"dependencies":{}}\n');
  }
  git('-C', wt, 'add', '.');
  git('-C', wt, 'commit', '-qm', 'feat');

  const bwrap = path.join(tmp, 'bwrap');
  // strictBwrap mimics real bwrap: a --bind destination reached through a symlink cannot have its parents made.
  const strict = `for A in "$@"; do [ "$A" = "--" ] && break; if [ "$P" = "--bind" ] && [ "$A" != "$(realpath "$A")" ]; then echo "bwrap: Can't mkdir parents for $A: No such file or directory" >&2; exit 1; fi; P="$A"; done\n`;
  fs.writeFileSync(bwrap, '#!/bin/sh\n' + (brokenBwrap ? 'echo "bwrap: Cannot start sandbox" >&2; exit 1\n' : '') + (strictBwrap ? strict : '') + 'while [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });

  const marker = path.join(tmp, 'unity-ran');
  const editorBin = path.join(tmp, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(editorBin), { recursive: true });
  fs.writeFileSync(editorBin, `#!/bin/sh
LOG=""
PREV=""
PROJECT=""
for ARG in "$@"; do
  if [ "$PREV" = "-logFile" ]; then LOG="$ARG"; fi
  if [ "$PREV" = "-projectPath" ]; then PROJECT="$ARG"; fi
  PREV="$ARG"
done
echo "$PROJECT" >> "${marker}"
RELEASE_FILE="${release}"
${unityScript}
`, { mode: 0o755 });

  const notes = [];
  const logs = [];
  const broker = new UnityBroker({
    hiveRoot: () => hive,
    agent: (id) => (id === 'a1' ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: (id, subject, body) => notes.push({ id, subject, body }),
    log: (e) => logs.push(e),
    editorRoot: () => path.join(tmp, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(tmp, 'userhome'),
    killGraceSec: 1,
    maxConcurrent: () => maxConcurrent,
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    unityProcesses: () => [],
    readMeminfo: () => 'MemAvailable:   67108864 kB\n',
    cgroupIo: NO_CGROUPS,
  });

  const timer = setInterval(() => { if (!noBroker) void broker.tick(); }, 25);
  t.after(() => clearInterval(timer));

  const ranLines = () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean) : []);
  return {
    tmp, hive, repo, wt, g1, release, broker, logs, ranLines,
    opts: {
      repo,
      worktree: wt,
      branch: 'feat',
      target: 'main',
      testCommand: testCommand ?? 'node -e "process.exit(0)"',
      hiveRoot: hive,
      releaseCompilePollMs: 15,
      releaseCompileTimeoutSec: 10
    }
  };
}

const rc = (r) => r.checks.find((c) => c.name === 'release-compile');

test('releaseCompileScript detects scripts/check-release-compile.sh when present and returns null when absent', (t) => {
  const withScript = rig(t, { hasScript: true });
  assert.equal(releaseCompileScript(withScript.wt), path.join('scripts', 'check-release-compile.sh'));
  const withoutScript = rig(t, { hasScript: false });
  assert.equal(releaseCompileScript(withoutScript.wt), null);
});

test('a branch that fails the release-compile check is refused even when testCommand passes, and reports error lines', linuxOnly, async (t) => {
  const { opts } = rig(t, {
    unityScript: `
printf "Assets/Scripts/HealthBarView.cs(42,13): error CS0103: The name 'CleanCaptureMode' does not exist in the current context\\n" >> "$LOG"
printf "RELEASE_COMPILE: FAIL (WebGL)\\n" >> "$LOG"
exit 1
`
  });
  const r = await mergePreflightAsync(opts);
  assert.equal(r.verdict, 'fail');
  assert.equal(r.ok, false);
  assert.equal(r.checks.find((c) => c.name === 'tests').status, 'pass');
  const check = rc(r);
  assert.ok(check, 'expected release-compile check');
  assert.equal(check.status, 'fail');
  assert.match(check.detail, /CS0103/);
  assert.match(check.detail, /CleanCaptureMode/);
  assert.match(check.detail, /RELEASE_COMPILE: FAIL/);
});

test('a merge that skips tests still runs release-compile, so skipTests cannot land a broken player build', linuxOnly, async (t) => {
  const { opts } = rig(t, {
    unityScript: `
printf "Assets/Scripts/Foo.cs(9,5): error CS0103: The name 'EditorOnly' does not exist in the current context\\n" >> "$LOG"
printf "RELEASE_COMPILE: FAIL (WebGL)\\n" >> "$LOG"
exit 1
`
  });
  const r = await mergePreflightAsync({ ...opts, testCommand: undefined, skipTests: true });
  assert.equal(r.ok, false);
  assert.equal(rc(r).status, 'fail');
  assert.match(rc(r).detail, /CS0103/);
});

test('release-compile seeds the worktree with the host resolved git packages so Unity resolves offline', linuxOnly, async (t) => {
  const { opts, wt } = rig(t, {
    gitPackage: true,
    // Unity with no network passes only when the locked git package is already in the project's PackageCache.
    unityScript: `
if [ -f "$PROJECT/Library/PackageCache/com.cysharp.unitask@ad5ed25e82a3/package.json" ]; then printf "RELEASE_COMPILE: PASS (WebGL)\\n" >> "$LOG"; exit 0; fi
printf "An error occurred while resolving packages: com.cysharp.unitask: Could not resolve host: github.com\\n" >> "$LOG"; exit 1
`
  });
  const r = await mergePreflightAsync(opts);
  assert.equal(rc(r).status, 'pass', rc(r).detail);
  assert.ok(!fs.existsSync(path.join(wt, 'Library', 'PackageCache', 'com.unity.other@111111111111')), 'only packages the lock marks git are seeded');
});

test("a release compile check leaves no link to main's art in the checkout", linuxOnly, async (t) => {
  const { opts, wt, repo } = rig(t, {
    ignoredPlugin: true,
    // Without DOTween the compile fails with CS0246 (DG); it passes only when the plugin dir is present.
    unityScript: `
DLL="$PROJECT/Assets/Demigiant/DOTween/DOTween.dll"
if [ -f "$DLL" ]; then printf rewritten > "$DLL"; printf "RELEASE_COMPILE: PASS (WebGL)\\n" >> "$LOG"; exit 0; fi
printf "FallLandingTests.cs(8,7): error CS0246: The type or namespace name 'DG' could not be found\\n" >> "$LOG"; exit 1
`
  });
  const r = await mergePreflightAsync(opts);
  assert.equal(rc(r).status, 'pass', rc(r).detail);
  const rel = 'Assets/Demigiant/DOTween/DOTween.dll';
  const mainDll = () => fs.readFileSync(path.join(repo, rel), 'utf8');
  assert.equal(mainDll(), 'dll', 'the compile run wrote to the main checkout');
  // A later Unity run on the worktree writes in place: through a hardlink or symlink that would change main's file.
  put(wt, rel, 'written in the worktree');
  assert.equal(mainDll(), 'dll', 'a write in the worktree reached the main checkout');
});

test('release-compile opens a scripts-only copy, so a fresh Library imports no art or audio (card 2085)', linuxOnly, async (t) => {
  const { opts, wt, tmp } = rig(t, {
    heavyAssets: true,
    // The full-tree import timed out at 600s; the project Unity opens must hold the scripts and nothing to import.
    unityScript: `
if [ -f "$PROJECT/Assets/Scripts/Player.cs" ] && [ -f "$PROJECT/Assets/Scripts/Player.cs.meta" ] && [ -f "$PROJECT/Assets/Scripts/Game.asmdef" ] \\
  && [ -f "$PROJECT/Packages/manifest.json" ] && [ -f "$PROJECT/ProjectSettings/ProjectVersion.txt" ] \\
  && [ ! -e "$PROJECT/Assets/Art/hero.png" ] && [ ! -e "$PROJECT/Assets/Sound/hit.wav" ]; then printf "RELEASE_COMPILE: PASS (WebGL)\\n" >> "$LOG"; exit 0; fi
printf "imported the whole tree\\n" >> "$LOG"; exit 1
`
  });
  const r = await mergePreflightAsync(opts);
  assert.equal(rc(r).status, 'pass', rc(r).detail);
  assert.ok(fs.existsSync(path.join(wt, 'Assets', 'Art', 'hero.png')), 'the worker worktree keeps its assets');
  const ran = fs.readFileSync(path.join(tmp, 'unity-ran'), 'utf8').trim().split('\n');
  assert.notEqual(ran[0], fs.realpathSync(wt), 'Unity opens a separate project');
  assert.ok(!fs.existsSync(ran[0]), 'the scripts-only copy is removed after the run');
});

test('a clean branch passes the release-compile check alongside the tests', linuxOnly, async (t) => {
  const { opts } = rig(t);
  const r = await mergePreflightAsync(opts);
  assert.equal(r.verdict, 'pass');
  assert.equal(r.ok, true);
  assert.equal(rc(r).status, 'pass');
});

test('a repo without scripts/check-release-compile.sh gets no release-compile check', linuxOnly, async (t) => {
  const { opts, ranLines } = rig(t, { hasScript: false });
  const r = await mergePreflightAsync(opts);
  assert.equal(rc(r), undefined);
  assert.equal(r.verdict, 'pass');
  assert.equal(ranLines().length, 0);
});

test('a worktree off the branch tip fails release-compile without launching Unity', linuxOnly, async (t) => {
  const { wt, opts, ranLines } = rig(t);
  git('-C', wt, 'checkout', '-q', '--detach', 'main');
  const r = await mergePreflightAsync(opts);
  assert.equal(rc(r).status, 'fail');
  assert.match(rc(r).detail, /not run: the worktree is not at the branch tip/);
  assert.equal(ranLines().length, 0);
});

test('release-compile queues through the Unity broker and respects the maxConcurrent run cap', linuxOnly, async (t) => {
  const { hive, g1, release, opts, ranLines } = rig(t, {
    maxConcurrent: 1,
    unityScript: `
case "$PROJECT" in
  */G1)
    while [ ! -f "$RELEASE_FILE" ]; do sleep 0.02; done
    exit 0
    ;;
esac
printf "RELEASE_COMPILE: PASS (WebGL)\\n" >> "$LOG"
exit 0
`
  });

  // Occupy the single Unity broker slot with an agent run on G1.
  fs.writeFileSync(path.join(hive, 'agents', 'a1', 'unity-requests', 'hold.json'), JSON.stringify({ project: g1, args: ['-quit'] }));
  for (let i = 0; i < 100 && ranLines().length < 1; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(ranLines().length, 1, 'G1 holding the single slot');

  const preflightPromise = mergePreflightAsync(opts);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(ranLines().length, 1, 'preflight must wait while the run cap is full');

  fs.writeFileSync(release, '');
  const r = await preflightPromise;
  assert.equal(r.verdict, 'pass');
  assert.equal(rc(r).status, 'pass');
  assert.equal(ranLines().length, 2);
});

test('handleCampMcpCallAwaited merge_preflight runs release-compile via the broker and returns its failure', linuxOnly, async (t) => {
  const { hive, opts } = rig(t, {
    unityScript: `
printf "Assets/Scripts/Bar.cs(3,1): error CS0246: The type or namespace name 'UnityEditor' could not be found\\n" >> "$LOG"
printf "RELEASE_COMPILE: FAIL (WebGL)\\n" >> "$LOG"
exit 1
`
  });
  const resp = await handleCampMcpCallAwaited('merge_preflight', {
    repo: opts.repo,
    worktree: opts.worktree,
    branch: opts.branch,
    target: opts.target,
    testCommand: opts.testCommand
  }, { hiveRoot: hive, agentId: 'god' });
  const parsed = JSON.parse(resp.content[0].text);
  assert.equal(parsed.verdict, 'fail');
  assert.equal(parsed.checks.find((c) => c.name === 'release-compile').status, 'fail');
  assert.match(parsed.checks.find((c) => c.name === 'release-compile').detail, /CS0246/);
});

test('release-compile passes when the hive root is a symlink (bwrap binds the real results dir)', linuxOnly, async (t) => {
  const r = rig(t, { symlinkedHive: true, strictBwrap: true });
  const res = await mergePreflightAsync(r.opts);
  assert.equal(rc(res).status, 'pass', rc(res).detail);
});

test('when Unity never starts, the release-compile detail carries the console.log line, not just "see unity.log"', linuxOnly, async (t) => {
  const r = rig(t, { brokenBwrap: true });
  const res = await mergePreflightAsync(r.opts);
  assert.equal(rc(res).status, 'fail');
  assert.match(rc(res).detail, /bwrap: Cannot start sandbox/);
});

test('release-compile project lives under the hive root, which the broker sandbox shares (a /tmp project vanished: "does not exist")', linuxOnly, async (t) => {
  const { opts, hive, ranLines } = rig(t, { heavyAssets: true });
  const r = await mergePreflightAsync(opts);
  assert.equal(rc(r).status, 'pass', rc(r).detail);
  const proj = fs.realpathSync(path.dirname(ranLines()[0]));
  assert.ok(proj.startsWith(fs.realpathSync(hive) + path.sep), `compile project ${ranLines()[0]} is outside the hive root`);
});

test('PackageCache compiler noise is not reported as the release-compile failure', linuxOnly, async (t) => {
  const { opts } = rig(t, {
    unityScript: `
printf "Library/PackageCache/com.unity.2d.pixel-perfect@e3ae982b672d/Editor/Converter/U2DToURPPixelPerfectConverter.cs(26,65): error CS0234: The type or namespace name 'PixelPerfectCamera' does not exist\\n" >> "$LOG"
printf "Assets/Scripts/Real.cs(1,1): error CS0103: RealBreak\\n" >> "$LOG"
exit 1
`
  });
  const d = rc(await mergePreflightAsync(opts)).detail;
  assert.match(d, /RealBreak/);
  assert.doesNotMatch(d, /PixelPerfectCamera/);
});

test('a missing compile project is a setup error with its own message, not a compile failure', linuxOnly, async (t) => {
  const { releaseCompileFailDetail } = loadTs('src/main/mergePreflight.ts');
  const d = releaseCompileFailDetail('project /tmp/camp-release-compile-CPCaDP does not exist', '');
  assert.match(d, /setup error/i);
  assert.match(d, /not a compile failure/i);
  assert.match(d, /camp-release-compile-CPCaDP/);
  assert.doesNotMatch(releaseCompileFailDetail('exit 1', 'x'), /setup error/i);
});

function commitFile(wt, rel, body) {
  fs.mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true });
  fs.writeFileSync(path.join(wt, rel), body);
  const run = (...a) => require('node:child_process').execFileSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' });
  run('add', '.'); run('commit', '-qm', 'edit ' + rel);
}

test('same compile inputs reuse a cached pass without running Unity again (card 3458)', linuxOnly, async (t) => {
  const { opts, ranLines } = rig(t);
  assert.equal(rc(await mergePreflightAsync(opts)).status, 'pass');
  assert.equal(ranLines().length, 1);
  const again = rc(await mergePreflightAsync(opts));
  assert.equal(again.status, 'pass');
  assert.match(again.detail, /cached pass/);
  assert.equal(ranLines().length, 1, 'Unity must not run a second time');
});

test('a changed .cs or .asmdef invalidates the cached pass; a non-compile file does not', linuxOnly, async (t) => {
  const { opts, wt, ranLines } = rig(t);
  await mergePreflightAsync(opts);
  commitFile(wt, 'Assets/Art/hero.png', 'png');
  await mergePreflightAsync(opts);
  assert.equal(ranLines().length, 1, 'art does not touch the key');
  commitFile(wt, 'Assets/Scripts/Player.cs', 'public class Player { int x; }\n');
  await mergePreflightAsync(opts);
  assert.equal(ranLines().length, 2, 'a .cs edit recompiles');
  commitFile(wt, 'Assets/Scripts/Game.asmdef', '{"name":"Game"}\n');
  await mergePreflightAsync(opts);
  assert.equal(ranLines().length, 3, 'a new asmdef recompiles');
});

test('a cached failure is never reused as a pass', linuxOnly, async (t) => {
  const { opts, ranLines } = rig(t, {
    unityScript: `
printf "RELEASE_COMPILE: FAIL (WebGL)\\n" >> "$LOG"
exit 1
`
  });
  assert.equal(rc(await mergePreflightAsync(opts)).status, 'fail');
  assert.equal(rc(await mergePreflightAsync(opts)).status, 'fail');
  assert.equal(ranLines().length, 2, 'the failure reran instead of being served from cache');
});

test('a changed gitignored plugin dll invalidates the cached pass (card louwgm)', linuxOnly, async (t) => {
  const { opts, repo, ranLines } = rig(t, { ignoredPlugin: true });
  assert.equal(rc(await mergePreflightAsync(opts)).status, 'pass');
  assert.equal(ranLines().length, 1);
  assert.match(rc(await mergePreflightAsync(opts)).detail, /cached pass/);
  assert.equal(ranLines().length, 1);
  // The plugin is read from the main checkout, the only tree that has it.
  put(repo, 'Assets/Demigiant/DOTween/DOTween.dll', 'dll v2');
  assert.equal(rc(await mergePreflightAsync(opts)).status, 'pass');
  assert.equal(ranLines().length, 2, 'a plugin change must recompile');
});

/** The test plays the broker and owns the clock: polls counts the preflight's clock reads. */
function queuedPreflight(t) {
  const r = rig(t, { noBroker: true });
  const real = Date.now.bind(Date);
  const clock = { offset: 0, reads: 0 };
  t.mock.method(Date, 'now', () => { clock.reads++; return real() + clock.offset; });
  const requests = path.join(r.hive, 'unity-preflight', 'requests');
  const queued = () => (fs.existsSync(requests) ? fs.readdirSync(requests).filter((f) => f.endsWith('.json')) : []);
  const done = { result: null };
  const run = mergePreflightInPlace(r.opts).then((res) => (done.result = res));
  const polls = async () => { const at = clock.reads; await until(() => done.result || clock.reads > at + 5); };
  return { ...r, clock, requests, queued, done, run, polls };
}

test('release-compile\'s result deadline counts from the claim, so time queued does not fail it', linuxOnly, async (t) => {
  const q = queuedPreflight(t);
  await until(() => q.queued().length === 1);
  const [name] = q.queued();
  q.clock.offset = 11 * 60_000;
  await q.polls();
  assert.equal(q.done.result, null, JSON.stringify(q.done.result && rc(q.done.result)));
  fs.mkdirSync(path.join(q.requests, '.running'), { recursive: true });
  fs.renameSync(path.join(q.requests, name), path.join(q.requests, '.running', name));
  await q.polls();
  assert.equal(q.done.result, null);
  put(q.hive, `unity-preflight/results/${name.slice(0, -5)}/result.json`, JSON.stringify({ ok: true, durationSec: 3 }));
  assert.equal(rc(await q.run).status, 'pass');
});

test('release-compile withdraws a request the broker never claims', linuxOnly, async (t) => {
  const q = queuedPreflight(t);
  await until(() => q.queued().length === 1);
  q.clock.offset = 46 * 60_000;
  const check = rc(await q.run);
  assert.equal(check.status, 'fail');
  assert.match(check.detail, /did not start it within 45 min/);
  assert.equal(q.queued().length, 0);
});
