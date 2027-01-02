'use strict';

// Card camp-worker-shell-reaches-libvirt: an agent outside sandboxedAgents had no jail at all, and its
// shell reached the system libvirt socket. Every agent spawn goes through withJail, so one without a
// jail plan still gets the host fence. The live tests only connect to sockets and send nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const { join } = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const loadTs = require('../test-support/load-ts.cjs');
const { JAILED, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');

const { withJail } = loadTs('src/main/agentJail.ts');
const run = promisify(execFile);
const RUNTIME = '/run/user/' + (process.getuid ? process.getuid() : 0);

/** Prints "open <path>" or "shut <path>" for each path, from a shell like a worker's. */
const PROBE = `const net = require('node:net');
for (const p of process.argv.slice(1)) {
  const c = net.connect(p);
  c.on('connect', () => { console.log('open ' + p); c.destroy(); });
  c.on('error', () => console.log('shut ' + p));
}`;
const probeArgv = (paths) => ['-c', 'exec "$0" -e "$1" "${@:2}"', process.execPath, PROBE, ...paths];

async function probe(wrapped) {
  const { stdout } = await run(wrapped.file, wrapped.args, { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  return stdout.trim().split('\n').sort();
}

function live(t, paths) {
  const here = paths.filter((p) => fs.existsSync(p));
  if (!here.length) t.skip('none of these sockets is visible here');
  return here;
}

for (const [name, paths] of [
  ['Docker, Podman and system bus', ['/run/docker.sock', '/run/podman/podman.sock', '/run/containerd/containerd.sock', '/run/dbus/system_bus_socket']],
  ['libvirt', ['libvirt-sock', 'libvirt-sock-ro', 'libvirt-admin-sock'].flatMap((s) => ['/run/libvirt/' + s, '/var/run/libvirt/' + s])],
  ['user bus and systemd', [RUNTIME + '/bus', RUNTIME + '/systemd/private']]
]) {
  test('a worker with no jail plan cannot reach the ' + name + ' sockets', async (t) => {
    const here = live(t, paths);
    if (!here.length) return;
    const got = await probe(withJail('/bin/bash', probeArgv(here), undefined));
    assert.deepEqual(got, here.map((p) => 'shut ' + p).sort());
  });
}

async function listen(t, path) {
  const server = net.createServer((c) => c.destroy());
  await new Promise((ok) => server.listen(path, ok));
  t.after(() => server.close());
}

async function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(join(jailFixtureRoot(), 'hf-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(join(base, 'dir'));
  fs.symlinkSync(join(base, 'dir'), join(base, 'link'));
  fs.mkdirSync(join(base, 'other'));
  const paths = [join(base, 'dir', 'a'), join(base, 'link', 'a'), join(base, 'other', 'b'), join(base, 'open')];
  for (const p of [paths[0], paths[2], paths[3]]) await listen(t, p);
  return { base, paths, hide: [join(base, 'link'), join(base, 'other'), join(base, 'missing')] };
}

const MODES = [['unshare', undefined], ['bwrap', false]];
for (const [mode, unshare] of MODES) {
  test('the fence hides the socket folders and a symlink to one, and nothing else (' + mode + ')', { skip: JAILED && 'inside a hive jail: no new mounts' }, async (t) => {
    const { fenceHost } = loadTs('src/main/hostFence.ts');
    const f = await fixture(t);
    const got = await probe(fenceHost('/bin/bash', probeArgv(f.paths), { hide: f.hide, keep: [], unshare }));
    assert.deepEqual(got, [...f.paths.slice(0, 3).map((p) => 'shut ' + p), 'open ' + f.paths[3]].sort());
  });
}

// Review send-back: a bwrap inside the fence's bwrap cannot start, so the fallback adds its covers to the command's own.
test('the bwrap fallback covers inside a command that is already bwrap, without nesting one', { skip: process.platform !== 'linux' }, (t) => {
  const { fenceHost } = loadTs('src/main/hostFence.ts');
  const dir = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'hf-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const got = fenceHost('/opt/bin/bwrap', ['--ro-bind', '/', '/', '--bind', '/a', '/a', '--', 'x'], { hide: [dir], keep: [], unshare: false, bwrap: true });
  assert.deepEqual(got, { file: '/opt/bin/bwrap', args: ['--ro-bind', '/', '/', '--tmpfs', dir, '--bind', '/a', '/a', '--', 'x'] });
});

test('a command that is already bwrap starts and is covered on the fallback', { skip: JAILED && 'inside a hive jail: no new mounts' }, async (t) => {
  const { fenceHost } = loadTs('src/main/hostFence.ts');
  const f = await fixture(t);
  const own = ['--ro-bind', '/', '/', '--unshare-pid', '--', '/bin/bash', ...probeArgv(f.paths)];
  const got = await probe(fenceHost('/usr/bin/bwrap', own, { hide: f.hide, keep: [], unshare: false }));
  assert.deepEqual(got, [...f.paths.slice(0, 3).map((p) => 'shut ' + p), 'open ' + f.paths[3]].sort());
});

// Review send-back: a cover on the socket itself came off when the host daemon restarted, and a socket
// that did not exist at spawn was never covered. The shell probes only after the host has made both.
for (const [mode, unshare] of MODES) {
  test('a socket the host recreates or creates after the spawn stays out of reach (' + mode + ')', { skip: JAILED && 'inside a hive jail: no new mounts' }, async (t) => {
    const { fenceHost } = loadTs('src/main/hostFence.ts');
    const base = fs.realpathSync(fs.mkdtempSync(join(jailFixtureRoot(), 'hf-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const run = join(base, 'run');
    fs.mkdirSync(join(run, 'daemon'), { recursive: true });
    fs.mkdirSync(join(run, 'kept'));
    const restarted = join(run, 'docker.sock');
    const paths = [restarted, join(run, 'late.sock'), join(run, 'daemon', 'sock'), join(run, 'kept', 'ok')];
    await listen(t, restarted);
    await listen(t, paths[3]);
    const w = fenceHost('/bin/bash', ['-c', 'echo ready; read go; ' + 'exec "$0" -e "$1" "${@:2}"', process.execPath, PROBE, ...paths],
      { hide: [run], keep: [join(run, 'kept')], unshare });
    const child = spawn(w.file, w.args, { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    let out = '';
    const ready = new Promise((ok) => child.stdout.on('data', (d) => { out += d; if (out.includes('ready')) ok(); }));
    const done = new Promise((ok) => child.on('close', ok));
    await Promise.race([ready, done]);
    fs.unlinkSync(restarted);
    for (const p of paths.slice(0, 3)) await listen(t, p);
    child.stdin.end('go\n');
    await done;
    assert.deepEqual(out.trim().split('\n').slice(1).sort(), [...paths.slice(0, 3).map((p) => 'shut ' + p), 'open ' + paths[3]].sort());
  });
}

test('the fenced shell cannot lift the fence, keeps its uid and pid, and can still start a sandbox', { skip: JAILED && 'inside a hive jail: no new mounts' }, async (t) => {
  const { fenceHost } = loadTs('src/main/hostFence.ts');
  const f = await fixture(t);
  const script = [
    'echo "$$ $(id -u)"',
    'umount "$1" 2>/dev/null; unshare -Urm sh -c \'umount "$0" 2>/dev/null; umount -l "$0" 2>/dev/null; ls "$0"\' "$1"',
    '/usr/bin/bwrap --unshare-user --ro-bind / / -- echo nested'
  ].join('\n');
  const w = fenceHost('/bin/bash', ['-c', script, 'sh', join(f.base, 'dir')], { hide: f.hide, keep: [] });
  const child = execFile(w.file, w.args);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await new Promise((ok) => child.on('close', ok));
  assert.deepEqual(out.trim().split('\n'), [child.pid + ' ' + process.getuid(), 'nested']);
});

test('a fenced worker files a libvirt request and reads the answer the broker writes outside', async (t) => {
  const { LibvirtBroker, LIBVIRT_REQUESTS_DIR, LIBVIRT_RESULTS_DIR } = loadTs('src/main/libvirtBroker.ts');
  const hive = fs.mkdtempSync(join(jailFixtureRoot(), 'hf-hive-'));
  t.after(() => fs.rmSync(hive, { recursive: true, force: true }));
  const cwd = join(hive, 'agents', 'a1');
  fs.mkdirSync(cwd, { recursive: true });
  const shell = async (script) => {
    const w = withJail('/bin/bash', ['-c', script], undefined);
    return (await run(w.file, w.args, { cwd })).stdout;
  };
  await shell(`mkdir ${LIBVIRT_REQUESTS_DIR} && echo '{"op":"start"}' > ${LIBVIRT_REQUESTS_DIR}/j1.json`);
  const asked = [];
  const broker = new LibvirtBroker({
    hiveRoot: () => hive, allowed: () => true, log: () => {},
    run: async (argv) => { asked.push(argv); return { code: 0, stdout: 'done', stderr: '' }; }
  });
  await broker.tick();
  assert.deepEqual(asked, [['-c', 'qemu:///system', 'start', 'win11']]);
  assert.equal(JSON.parse(await shell(`cat ${LIBVIRT_RESULTS_DIR}/j1.json`)).ok, true);
});

test("a terminal carrying an agent's id is fenced, and Lime's own is left alone", async (t) => {
  const { PtyManager } = loadTs('src/main/pty.ts');
  const sock = '/run/libvirt/libvirt-sock-ro';
  if (!fs.existsSync(sock)) return t.skip('no libvirt socket visible here');
  const manager = new PtyManager();
  t.after(() => manager.killAll());
  for (const [id, env, want] of [['agent', { AGENT_ID: 'fence-test-1' }, 'shut'], ['mine', {}, 'open']]) {
    let out = '';
    const seen = new Promise((ok) => manager.setOutputObserver((pty, data) => {
      out += data;
      if (/(open|shut) \//.test(out)) ok();
    }));
    const r = manager.spawn({ id, cwd: process.cwd(), command: '/bin/bash', args: ['-c', 'ELECTRON_RUN_AS_NODE=1 "$0" -e "$1" "$2"; read line', process.execPath, PROBE, sock], env });
    assert.deepEqual(r, { ok: true });
    await seen;
    assert.match(out, new RegExp(want + ' ' + sock), id);
    out = '';
  }
});

test('a fenced shell keeps the resolver file and has a private runtime folder', { skip: JAILED && 'inside a hive jail: no new mounts' }, async () => {
  const { fenceHost } = loadTs('src/main/hostFence.ts');
  for (const [mode, unshare] of MODES) {
    const w = fenceHost('/bin/bash', ['-c', 'cat /etc/resolv.conf >/dev/null && echo resolv; stat -c "%a %U" "$0"; : > "$0/probe" && echo writable; ls /run', RUNTIME], { unshare });
    const { stdout } = await run(w.file, w.args);
    const lines = stdout.trim().split('\n');
    assert.deepEqual(lines.slice(0, 3), ['resolv', '700 ' + os.userInfo().username, 'writable'], mode);
    assert.equal(lines.includes('dbus'), false, mode);
    assert.equal(fs.existsSync(RUNTIME + '/probe'), false, mode);
  }
});

test('with no control socket folder on the host the command is left alone', () => {
  const { fenceHost } = loadTs('src/main/hostFence.ts');
  assert.deepEqual(fenceHost('/bin/true', ['x'], { hide: ['/nonexistent'] }), { file: '/bin/true', args: ['x'] });
});

// Send-back 2: inside a hive jail neither unshare nor bwrap can make a namespace, so an agent's shell
// there (its test runs included) could start nothing through withJail. The jail already hides the sockets.
test('where no sandbox can start, the command runs as it is only if no control socket is in reach', async (t) => {
  const { fenceHost } = loadTs('src/main/hostFence.ts');
  const base = fs.realpathSync(fs.mkdtempSync(join(jailFixtureRoot(), 'hf-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(join(base, 'deep', 'er'), { recursive: true });
  const none = { hide: [base], keep: [], unshare: false, bwrap: false };
  const plain = { file: '/bin/true', args: ['x'] };
  await listen(t, join(base, 'agent'));
  assert.deepEqual(fenceHost('/bin/true', ['x'], { ...none, keep: [join(base, 'agent')] }), plain, 'a kept socket');
  assert.notDeepEqual(fenceHost('/bin/true', ['x'], none), plain, 'a socket in the folder');
  assert.notDeepEqual(fenceHost('/bin/true', ['x'], { ...none, keep: [join(base, 'deep')] }), plain, 'a socket beside a kept entry');
  await listen(t, join(base, 'deep', 'er', 's'));
  assert.notDeepEqual(fenceHost('/bin/true', ['x'], { ...none, keep: [join(base, 'agent')] }), plain, 'a nested socket');
  fs.rmSync(join(base, 'agent'));
  fs.rmSync(join(base, 'deep'), { recursive: true });
  assert.deepEqual(fenceHost('/bin/true', ['x'], none), plain, 'an empty folder');
  assert.notDeepEqual(fenceHost('/bin/true', ['x'], { ...none, bwrap: true }), plain, 'bwrap works, so it fences');
});

test('where a fence can start, an empty folder is covered too: its socket can come later', (t) => {
  const { fenceHost } = loadTs('src/main/hostFence.ts');
  const base = fs.realpathSync(fs.mkdtempSync(join(jailFixtureRoot(), 'hf-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const w = fenceHost('/bin/true', ['x'], { hide: [base], keep: [], unshare: true });
  assert.ok(w.file !== '/bin/true' && w.args.includes(base), JSON.stringify(w));
});

/** A fake /run whose user folder is the runtime dir, with a live socket where Claude Code puts its own. */
async function sessionRuntime(t) {
  const base = fs.realpathSync(fs.mkdtempSync(join(jailFixtureRoot(), 'hf-')));
  const had = process.env.XDG_RUNTIME_DIR;
  t.after(() => {
    if (had === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = had;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const run = join(base, 'run');
  const user = join(run, 'user');
  process.env.XDG_RUNTIME_DIR = user;
  fs.mkdirSync(join(user, 'cc-socks'), { recursive: true });
  const socket = join(user, 'cc-socks', '7.sock');
  await listen(t, socket);
  return { run, user, socket };
}

test('the sockets of the session itself do not stop a command where no sandbox can start', async (t) => {
  const { fenceHost } = loadTs('src/main/hostFence.ts');
  const f = await sessionRuntime(t);
  const none = { hide: [f.run], keep: [], unshare: false, bwrap: false };
  const plain = { file: '/bin/true', args: ['x'] };
  assert.deepEqual(fenceHost('/bin/true', ['x'], none), plain);
  await listen(t, join(f.user, 'bus'));
  assert.notDeepEqual(fenceHost('/bin/true', ['x'], none), plain, 'one more socket beside cc-socks');
});

for (const [mode, unshare] of MODES) {
  test("a fenced command cannot see the other sessions' sockets (" + mode + ')', { skip: JAILED && 'inside a hive jail: no new mounts' }, async (t) => {
    const { fenceHost } = loadTs('src/main/hostFence.ts');
    const f = await sessionRuntime(t);
    const got = await probe(fenceHost('/bin/bash', probeArgv([f.socket]), { hide: [f.run], unshare }));
    assert.deepEqual(got, ['shut ' + f.socket]);
  });
}

test('the folders of the deb lxd, snap lxd and incus sockets are covered', () => {
  const dirs = loadTs('src/main/hostFence.ts').hostControlDirs();
  for (const d of ['/var/lib/lxd', '/var/snap/lxd/common/lxd', '/var/lib/incus']) assert.ok(dirs.includes(d), d);
});
