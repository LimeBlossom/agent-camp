'use strict';

// Card camp-gate-and-unity-behind-host-fence: main runs agent-written code itself, in a merge check and in a Unity
// run, and both reached the libvirt and user-bus sockets. The fence is replaced by a marker here, so these run on any
// host and inside a jail; test/host-fence.test.cjs proves what the fence hides.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');
const { until } = require('../test-support/wait.cjs');

const fence = loadTs('src/main/hostFence.ts');
const realFence = fence.fenceHost;
fence.fenceHost = (file, args) => ({ file: '/usr/bin/env', args: ['CAMP_TEST_FENCED=yes', file, ...args] });
test.after(() => { fence.fenceHost = realFence; });

const preflight = loadTs('src/main/mergePreflight.ts');

function tree(t, scripts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts }));
  return dir;
}

const SAY = 'echo "fenced=$CAMP_TEST_FENCED"';

test('the typecheck of a merge check runs behind the host fence', (t) => {
  const dir = tree(t, { typecheck: SAY });
  const [check] = preflight.typecheckChecks(dir, dir, 60_000);
  assert.match(check.detail, /fenced=yes/);
});

test('the typecheck the caller does not wait on runs behind the host fence', async (t) => {
  const dir = tree(t, { typecheck: SAY + '; exit 1' });
  execFileSync('git', ['init', '-q', dir]);
  const got = await preflight.doneTypecheckAsync(dir);
  assert.match(JSON.stringify(got), /fenced=yes/);
});

test('a Unity run is fenced inside its scope, so systemd-run keeps the user bus it needs', { skip: process.platform !== 'linux' }, async (t) => {
  const { UnityBroker } = loadTs('src/main/unityBroker.ts');
  const disk = installFakeDisk(t, Date.parse('2026-12-29T18:00:00Z'));
  const home = '/fake/md-unity-fence';
  const hive = path.join(home, 'hive');
  const project = path.join(home, 'ws', 'p');
  for (const d of [path.join(project, 'Assets'), path.join(project, 'ProjectSettings'), path.join(hive, 'agents', 'a1', 'unity-requests')]) disk.mkdirSync(d, { recursive: true });
  disk.writeFileSync(path.join(project, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  const bwrap = path.join(home, 'bwrap');
  const editor = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  disk.mkdirSync(path.dirname(editor), { recursive: true });
  for (const f of [bwrap, editor]) disk.writeFileSync(f, '');
  const fio = fakeBrokerIo();
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => ({ unity: true, cwd: path.join(home, 'ws'), extraDirs: [] }),
    notify: () => {},
    log: () => {},
    io: fio.io,
    packageCacheSource: () => null,
    gitignoredAssets: () => null,
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    unityProcesses: () => []
  }));
  const file = path.join(hive, 'agents', 'a1', 'unity-requests', 'r1.json');
  disk.writeFileSync(file, JSON.stringify({ id: 'r1', project }));
  broker.handle('a1', file);
  await until(() => fio.children.length > 0);
  // MD_NO_AGENT_SCOPE (load-ts) leaves the scope off, so what is spawned is what would go inside it.
  const [{ file: spawned, args }] = fio.children;
  const argv = [spawned, ...args];
  const fencedAt = argv.indexOf('CAMP_TEST_FENCED=yes');
  // The fence is handed bwrap itself, not a priority wrapper around it: it can only add its covers to a bwrap it sees.
  assert.ok(fencedAt >= 0 && argv[fencedAt + 1] === bwrap, argv.slice(0, 8).join(' '));
});

// Review send-back: on the bwrap fallback the fence's command, not the supervisor, leads the process group. A shell
// that stays as the parent has the same shape and needs no namespaces.
function underALeader(t) {
  const marker = fence.fenceHost;
  fence.fenceHost = (file, args) => ({ file: '/bin/sh', args: ['-c', '"$@"; true', 'sh', file, ...args] });
  t.after(() => { fence.fenceHost = marker; });
}

const gone = (pid) => {
  try { return /\) Z /.test(fs.readFileSync('/proc/' + pid + '/stat', 'utf8')); } catch { return true; /* reaped */ }
};

// The script's shell is a child of npm, and npm of the supervisor.
const KILL_SUPERVISOR = 'kill -9 $(grep ^PPid: /proc/$PPID/status | cut -f2)';

for (const [end, last] of [['ends', 'exit 0'], ['is killed', KILL_SUPERVISOR]]) {
  test('a background process of a merge check dies when a supervisor that does not lead its group ' + end, { skip: process.platform !== 'linux', timeout: 60_000 }, async (t) => {
    underALeader(t);
    const dir = tree(t, { typecheck: 'sleep 600 >/dev/null 2>&1 & echo $! > pid; ' + last });
    preflight.typecheckChecks(dir, dir, 60_000);
    const pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
    t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } });
    await until(() => gone(pid));
  });
}

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();

/** A repo whose branch adds one test that passes only behind the fence. */
function branchWithFencedTest(t) {
  const dir = tree(t, {});
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  const base = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'work');
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'test', 'fenced.test.cjs'), "require('node:test')('fenced', () => require('node:assert').equal(process.env.CAMP_TEST_FENCED, 'yes'));\n");
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'test');
  return { dir, base, head: git(dir, 'rev-parse', 'HEAD') };
}

test('a gate step is fenced', () => {
  const { inGateScope } = loadTs('src/main/agentScope.ts');
  const run = inGateScope('true', [], 100);
  assert.ok([run.file, ...run.args].includes('CAMP_TEST_FENCED=yes'));
});

test('the red-on-base check runs the branch tests behind the fence', async (t) => {
  const { redAtHead } = loadTs('src/main/redOnBase.ts');
  const r = branchWithFencedTest(t);
  const got = await redAtHead(r.dir, r.head, r.base);
  assert.equal(got.red, false, got.output);
});

test('the done precheck runs the branch tests behind the fence', async (t) => {
  const { runDonePrecheck } = loadTs('src/main/donePrecheck.ts');
  const r = branchWithFencedTest(t);
  const got = await runDonePrecheck({ repo: r.dir, branch: 'work', head: r.head, target: 'main', targetHead: r.base, lane: 'camp' }, { staticTests: [] });
  assert.equal(got.refusal, null, got.evidence);
  assert.match(got.evidence, /pass/i);
});

test('a prompt render of a commit under review is fenced', (t) => {
  const { renderedPromptChars } = loadTs('src/main/promptRender.ts');
  const r = branchWithFencedTest(t);
  for (const d of ['src', 'test-support']) {
    fs.mkdirSync(path.join(r.dir, d));
    fs.writeFileSync(path.join(r.dir, d, 'f'), 'x');
  }
  git(r.dir, 'add', 'src', 'test-support');
  git(r.dir, 'commit', '-q', '-m', 'render tree');
  r.head = git(r.dir, 'rev-parse', 'HEAD');
  const ran = [];
  const marker = fence.fenceHost;
  // The git archive that fills the tree is fenced too, by childProcess.ts; this counts the render itself.
  fence.fenceHost = (file, args) => { if (file === process.execPath) ran.push(args); return marker(file, args); };
  t.after(() => { fence.fenceHost = marker; });
  fs.mkdirSync(path.join(r.dir, 'node_modules'));
  renderedPromptChars(r.dir, r.head, (cwd, args) => ({ status: 0, stdout: git(cwd, ...args), stderr: '' }));
  assert.equal(ran.length, 1);
});

test('the fence says which paths it hides', { skip: process.platform !== 'linux' }, () => {
  assert.equal(fence.fenceHides('/run/user/1000/pulse'), true);
  assert.equal(fence.fenceHides('/usr/bin'), false);
});
