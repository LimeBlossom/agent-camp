'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
// The swap tests pack real asar archives, so they need the repo's node_modules linked into this worktree.
let asar;
try { asar = require('@electron/asar'); } catch (e) {
  if (e.code !== 'MODULE_NOT_FOUND') throw e;
  throw new Error('camp-autobuild.test.cjs needs node_modules linked into this worktree (@electron/asar not found); link the repo\'s node_modules and rerun', { cause: e });
}
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite, completeCampMerge } = require('../test-support/camp-merge-suite.cjs');

const { mergeBranch } = loadTs('src/main/campTools.ts');
const { evaluateAndExecuteFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const buildScript = path.resolve(__dirname, '../local-build.sh');
const settleMs = 1000;

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-autobuild-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  const worktree = path.join(root, 'worker');
  const stage = path.join(root, 'stage');
  const installDir = path.join(root, 'install');
  const builds = path.join(installDir, 'builds');
  const launcher = path.join(installDir, 'current.AppImage');
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(stage, 'dist-next'), { recursive: true });
  fs.mkdirSync(builds, { recursive: true });
  git(repo, 'init', '-b', 'lime/local');
  stageCampSuite(repo);
  git(repo, 'commit', '--allow-empty', '-m', 'base');
  git(repo, 'worktree', 'add', '-b', 'worker', worktree);
  const base = git(repo, 'rev-parse', 'HEAD');
  const image = sha => path.join(builds, 'PokeCamp-' + sha + '.AppImage');
  fs.writeFileSync(image(base), 'last good package');
  fs.symlinkSync(image(base), launcher);
  return { repo, worktree, stage, installDir, builds, launcher, image, base };
}

async function advance({ repo, worktree }, via) {
  git(worktree, 'commit', '--allow-empty', '-m', via);
  const options = { repo, worktree, branch: 'worker' };
  const result = via === 'boss'
    ? mergeBranch({ ...options, target: 'lime/local' })
    : await completeCampMerge((campSuite) => evaluateAndExecuteFfMerge({ ...options, kind: 'Camp', text: '', campSuite }));
  assert.equal(result.ok, true, JSON.stringify(result));
  return git(repo, 'rev-parse', 'refs/heads/lime/local');
}

function queue(f, packageTip, extra = {}) {
  const { CampBuildQueue } = loadTs('src/main/campBuildQueue.ts');
  const events = [];
  const mail = [];
  const buildQueue = new CampBuildQueue({
    repo: f.repo, installDir: f.installDir, settleMs,
    packageTip, ...extra, log: event => events.push(event),
    mailBoss: (subject, body) => mail.push({ subject, body })
  });
  return { buildQueue, events, mail };
}

// Stands in for the built propose MCP: one chunk beside it, and a tools/list answer once stdin ends.
const PROPOSE_SERVER = [
  "require('./chunk-abc123.js');",
  "process.stdin.resume();",
  "process.stdin.on('end', () => process.stdout.write(JSON.stringify({ result: { tools: [{ name: 'propose_card' }] } }) + '\\n'));"
].join('\n');
const proposeDir = f => path.join(f.installDir, 'propose-mcp');

// Stands in for tools/camp-start-check.cjs (its own tests: camp-start-check.test.cjs); FIXTURE_CHECK is its exit code.
const START_CHECK = "process.exit(Number(process.env.FIXTURE_CHECK || 0));\n";

async function stageImage(f, embeddedSha, proposeServer = PROPOSE_SERVER) {
  fs.mkdirSync(path.join(f.stage, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(f.stage, 'tools', 'camp-start-check.cjs'), START_CHECK);
  const outMain = path.join(f.stage, 'out', 'main');
  fs.mkdirSync(outMain, { recursive: true });
  fs.writeFileSync(path.join(outMain, 'campProposeMcpServer.js'), proposeServer);
  fs.writeFileSync(path.join(outMain, 'chunk-abc123.js'), 'module.exports = 1;\n');
  const payload = path.join(f.stage, 'payload');
  fs.mkdirSync(path.join(payload, 'out'), { recursive: true });
  fs.writeFileSync(path.join(payload, 'out', 'camp-build-sha'), embeddedSha + '\n');
  const archive = path.join(f.stage, 'fixture.asar');
  await asar.createPackage(payload, archive);
  // Emulate the AppImage runtime's extraction mode. Any launch attempt fails.
  fs.writeFileSync(path.join(f.stage, 'dist-next', 'PokeCamp.AppImage'), [
    '#!/bin/sh',
    'set -eu',
    'test "$1" = --appimage-extract',
    'test "$2" = resources/app.asar',
    'mkdir -p squashfs-root/resources',
    'cp "$FIXTURE_ASAR" squashfs-root/resources/app.asar'
  ].join('\n'), { mode: 0o755 });
  return archive;
}

function swap(f, sha, archive, extraEnv = {}) {
  return spawnSync('bash', [buildScript, 'swap'], {
    encoding: 'utf8',
    env: {
      ...process.env, MD_ROOT: f.stage, MD_CAMP_INSTALL_DIR: f.installDir,
      MD_BUILD_SHA: sha, FIXTURE_ASAR: archive, MD_RUNNING: '1',
      NODE_PATH: path.resolve(__dirname, '../node_modules'), ...extraEnv
    }
  });
}

test('a Boss merge queues one build and logs the packaged tip and path', async t => {
  const f = fixture(t);
  const calls = [];
  const { buildQueue, events } = queue(f, async sha => {
    calls.push(sha);
    return f.image(sha);
  });
  await buildQueue.poll(0);
  const tip = await advance(f, 'boss');
  await buildQueue.poll(1);
  await buildQueue.poll(settleMs + 1);
  await buildQueue.poll(2 * settleMs);
  assert.deepEqual(calls, [tip]);
  assert.deepEqual(events, [{ kind: 'build-done', sha: tip, path: f.image(tip) }]);
});

test('quick Boss and worker auto-ff merges produce one build of the newest tip', async t => {
  const f = fixture(t);
  const calls = [];
  const { buildQueue } = queue(f, async sha => {
    calls.push(sha);
    return f.image(sha);
  });
  await buildQueue.poll(0);
  await advance(f, 'boss');
  await buildQueue.poll(1);
  const tip = await advance(f, 'worker');
  await buildQueue.poll(2);
  await buildQueue.poll(settleMs + 1);
  assert.deepEqual(calls, []);
  await buildQueue.poll(settleMs + 2);
  assert.deepEqual(calls, [tip]);
});

test('a failed package keeps the launcher and logs and mails the build failure once', async t => {
  const f = fixture(t);
  let attempts = 0;
  const { buildQueue, events, mail } = queue(f, async () => {
    attempts++;
    throw new Error('fixture compiler failure');
  });
  await buildQueue.poll(0);
  const tip = await advance(f, 'boss');
  await buildQueue.poll(1);
  await buildQueue.poll(settleMs + 1);
  await buildQueue.poll(2 * settleMs);
  assert.equal(attempts, 1);
  assert.equal(fs.readlinkSync(f.launcher), f.image(f.base));
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'build-error');
  assert.equal(events[0].sha, tip);
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /fixture compiler failure/);
});

test('swap rejects a mismatched asar without repointing or pruning', async t => {
  const f = fixture(t);
  const tip = await advance(f, 'boss');
  const old = ['1', '2', '3'].map(digit => f.image(digit.repeat(40)));
  for (const file of old) fs.writeFileSync(file, 'old package');
  const result = swap(f, tip, await stageImage(f, f.base));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /sha|commit/i);
  assert.equal(fs.readlinkSync(f.launcher), f.image(f.base));
  assert.ok(old.every(file => fs.existsSync(file)));
});

test('verified swap repoints the launcher and retains rollback among three packages', async t => {
  const f = fixture(t);
  const tip = await advance(f, 'worker');
  const old = ['1', '2', '3'].map(digit => f.image(digit.repeat(40)));
  for (const file of old) fs.writeFileSync(file, 'old package');
  const unrelated = path.join(f.builds, 'other.AppImage');
  fs.writeFileSync(unrelated, 'unrelated package');
  const result = swap(f, tip, await stageImage(f, tip));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readlinkSync(f.launcher), f.image(tip));
  assert.equal(fs.readFileSync(f.image(f.base), 'utf8'), 'last good package');
  assert.equal(fs.readdirSync(f.builds).filter(name => name.startsWith('PokeCamp-')).length, 3);
  assert.ok(fs.existsSync(unrelated));
});

test('a build a merge moved past still installs: lime/local contains it', async t => {
  const f = fixture(t);
  const built = await advance(f, 'boss');
  const archive = await stageImage(f, built);
  await advance(f, 'worker');
  const result = swap(f, built, archive, { MD_CAMP_EXPECT_REPO: f.repo });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readlinkSync(f.launcher), f.image(built));
});

test('a build lime/local no longer contains leaves the launcher on the last good package', async t => {
  const f = fixture(t);
  const stale = await advance(f, 'boss');
  const archive = await stageImage(f, stale);
  git(f.repo, 'update-ref', 'refs/heads/lime/local', f.base);
  const result = swap(f, stale, archive, { MD_CAMP_EXPECT_REPO: f.repo });
  assert.equal(result.status, 75, result.stderr);
  assert.equal(fs.readlinkSync(f.launcher), f.image(f.base));
  assert.deepEqual(fs.readdirSync(f.builds), [path.basename(f.image(f.base))]);
  assert.ok(!fs.readdirSync(f.installDir).some(file => file.startsWith('.swap.')));
  assert.equal(fs.existsSync(proposeDir(f)), false);
});

test('verified swap publishes the propose MCP with the launcher, runnable from the install dir', async t => {
  const f = fixture(t);
  const tip = await advance(f, 'boss');
  const [previous, older] = ['1', '2'].map(digit => path.join(proposeDir(f), digit.repeat(40)));
  for (const dir of [previous, older]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.basename(previous), path.join(proposeDir(f), 'current'));
  const result = swap(f, tip, await stageImage(f, tip));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readlinkSync(path.join(proposeDir(f), 'current')), tip);
  const env = { ...process.env };
  delete env.NODE_PATH;
  const listed = spawnSync('node', [path.join(proposeDir(f), 'current', 'campProposeMcpServer.js')], {
    encoding: 'utf8', cwd: f.installDir, env, input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'
  });
  assert.match(listed.stdout, /propose_card/, listed.stderr);
  assert.deepEqual(fs.readdirSync(proposeDir(f)).sort(), [path.basename(previous), 'current', tip].sort());
});

test('swap refuses a build whose propose MCP cannot run on its own, before the launcher moves', async t => {
  const f = fixture(t);
  const tip = await advance(f, 'boss');
  const result = swap(f, tip, await stageImage(f, tip, "require('a-package-the-install-dir-lacks');"));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /propose MCP/);
  assert.equal(fs.readlinkSync(f.launcher), f.image(f.base));
  assert.equal(fs.existsSync(proposeDir(f)), false);
});

test('swap refuses a build with no propose MCP in out/main', async t => {
  const f = fixture(t);
  const tip = await advance(f, 'boss');
  const archive = await stageImage(f, tip);
  fs.rmSync(path.join(f.stage, 'out', 'main', 'campProposeMcpServer.js'));
  const result = swap(f, tip, archive);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /campProposeMcpServer/);
  assert.equal(fs.readlinkSync(f.launcher), f.image(f.base));
});

test('a lime/local move made by hand outside any harness merge produces one build; the same tip is not built again', async t => {
  const f = fixture(t);
  const calls = [];
  const { buildQueue, events } = queue(f, async sha => {
    calls.push(sha);
    fs.writeFileSync(f.image(sha), 'package');
    fs.rmSync(f.launcher);
    fs.symlinkSync(f.image(sha), f.launcher);
    return f.image(sha);
  });
  await buildQueue.poll(0);
  git(f.worktree, 'commit', '--allow-empty', '-m', 'by hand');
  git(f.repo, 'merge', '--ff-only', 'worker');
  const tip = git(f.repo, 'rev-parse', 'refs/heads/lime/local');
  await buildQueue.poll(1);
  await buildQueue.poll(settleMs + 1);
  await buildQueue.poll(5 * settleMs);
  await buildQueue.poll(9 * settleMs);
  assert.deepEqual(calls, [tip]);
  assert.equal(events.filter(e => e.kind === 'build-done').length, 1);
});

test('a tip whose build was skipped is retried after the retry interval, not left unbuilt', async t => {
  const f = fixture(t);
  const calls = [];
  const { buildQueue } = queue(f, async sha => {
    calls.push(sha);
    return calls.length === 1 ? null : f.image(sha);
  }, { retryMs: 5 * settleMs });
  await buildQueue.poll(0);
  git(f.worktree, 'commit', '--allow-empty', '-m', 'by hand');
  git(f.repo, 'merge', '--ff-only', 'worker');
  const tip = git(f.repo, 'rev-parse', 'refs/heads/lime/local');
  await buildQueue.poll(1);
  await buildQueue.poll(settleMs + 1);
  await buildQueue.poll(2 * settleMs);
  assert.deepEqual(calls, [tip]);
  await buildQueue.poll(7 * settleMs);
  await buildQueue.poll(20 * settleMs);
  assert.deepEqual(calls, [tip, tip]);
});

test('a tip the build script reports already installed (exit 76) is not retried', async t => {
  const f = fixture(t);
  const { buildQueue, events } = queue(f, undefined, {
    retryMs: 5 * settleMs,
    buildScript: async () => 'exit 76\n'
  });
  await buildQueue.poll(0);
  git(f.worktree, 'commit', '--allow-empty', '-m', 'by hand');
  git(f.repo, 'merge', '--ff-only', 'worker');
  await buildQueue.poll(1);
  await buildQueue.poll(settleMs + 1);
  await buildQueue.poll(7 * settleMs);
  await buildQueue.poll(20 * settleMs);
  assert.equal(events.filter(e => e.kind === 'build-skipped').length, 1);
});

test('autobuild refuses an INSTALL_DIR ending in builds instead of nesting builds/builds', t => {
  const f = fixture(t);
  const sha = f.base;
  const res = spawnSync('bash', [buildScript, 'autobuild', f.repo, sha, f.builds], { encoding: 'utf8' });
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /builds/);
  assert.equal(fs.existsSync(path.join(f.builds, 'builds')), false);
  assert.equal(fs.readlinkSync(f.launcher), f.image(f.base));
});

test('autobuild resolves a short SHA to the full commit and builds it', t => {
  const f = fixture(t);
  git(f.worktree, 'commit', '--allow-empty', '-m', 'short sha tip');
  git(f.repo, 'merge', '--ff-only', 'worker');
  const tip = git(f.repo, 'rev-parse', 'refs/heads/lime/local');
  const bin = path.join(path.dirname(f.repo), 'bin');
  const marker = path.join(path.dirname(f.repo), 'npm-ran');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\necho "$PWD" > "$FAKE_NPM_MARK"\nexit 9\n', { mode: 0o755 });
  const res = spawnSync('bash', [buildScript, 'autobuild', f.repo, tip.slice(0, 9), f.installDir], {
    encoding: 'utf8',
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, TMPDIR: path.dirname(f.repo), FAKE_NPM_MARK: marker }
  });
  assert.equal(res.status, 9, res.stderr);
  assert.ok(fs.existsSync(marker), 'the short SHA never reached the build step');
  assert.equal(fs.readlinkSync(f.launcher), f.image(f.base));
});

test('autobuild says why it refuses a SHA that matches no commit, instead of exiting silently', t => {
  const f = fixture(t);
  const res = spawnSync('bash', [buildScript, 'autobuild', f.repo, '1234567', f.installDir], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /1234567/);
  assert.equal(fs.readlinkSync(f.launcher), f.image(f.base));
});

test('autobuild says why it refuses a SHA that is not hex, instead of exiting silently', t => {
  const f = fixture(t);
  const res = spawnSync('bash', [buildScript, 'autobuild', f.repo, 'lime/local', f.installDir], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /lime\/local/);
});

for (const [name, code] of [['fails the start check', 1], ['cannot be start-checked in time', 77]]) {
  test('a build that ' + name + ' leaves the launcher, the builds and the propose MCP alone', async t => {
    const f = fixture(t);
    const tip = await advance(f, 'boss');
    const old = ['1', '2', '3'].map(n => f.image(n.repeat(40)));
    for (const image of old) fs.writeFileSync(image, 'older package');
    const before = fs.readdirSync(f.builds).sort();
    const result = swap(f, tip, await stageImage(f, tip), { FIXTURE_CHECK: String(code) });
    assert.equal(result.status, code, result.stderr);
    assert.equal(fs.readlinkSync(f.launcher), f.image(f.base));
    assert.deepEqual(fs.readdirSync(f.builds).sort(), before);
    assert.equal(fs.existsSync(proposeDir(f)), false);
  });
}

test('clean-up keeps the running image and the last build that passed the start check', async t => {
  const f = fixture(t);
  const running = f.image('1'.repeat(40));
  const lastGood = f.image('2'.repeat(40));
  fs.copyFileSync('/bin/sleep', running);
  fs.chmodSync(running, 0o755);
  fs.writeFileSync(lastGood, 'last good package');
  for (const [i, image] of [running, lastGood].entries()) fs.utimesSync(image, i + 1, i + 1);
  fs.symlinkSync(lastGood, path.join(f.installDir, 'last-good.AppImage'));
  const newer = ['3', '4', '5'].map(n => f.image(n.repeat(40)));
  for (const image of newer) fs.writeFileSync(image, 'newer package');
  const child = spawn(running, ['infinity']);
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject));
  const tip = await advance(f, 'boss');
  const result = swap(f, tip, await stageImage(f, tip));
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(running), 'removed the running image');
  assert.ok(fs.existsSync(lastGood), 'removed the last good image');
  assert.equal(fs.readlinkSync(path.join(f.installDir, 'last-good.AppImage')), f.image(tip));
  assert.deepEqual(newer.map(image => fs.existsSync(image)), [false, false, true], 'unprotected images are still pruned');
});

test('a start that was not checked is retried, then mailed as a failed build, never installed', async t => {
  const f = fixture(t);
  const { buildQueue, events, mail } = queue(f, undefined, {
    buildScript: async () => 'exit 77', loadPerCore: () => 0, buildTimeoutMs: 600_000
  });
  await buildQueue.poll(0);
  const tip = await advance(f, 'boss');
  await buildQueue.poll(1);
  await buildQueue.poll(settleMs + 1);
  assert.equal(mail.length, 0);
  assert.equal(events.at(-1).kind, 'build-retry-scheduled');
  assert.match(events.at(-1).tail, /not checked/);
  await buildQueue.poll(2 * settleMs);
  assert.equal(mail.length, 1);
  assert.match(mail[0].subject, new RegExp('build failed at ' + tip.slice(0, 8)));
  assert.match(mail[0].body, /not checked/);
  assert.equal(fs.readlinkSync(f.launcher), f.image(f.base));
});
