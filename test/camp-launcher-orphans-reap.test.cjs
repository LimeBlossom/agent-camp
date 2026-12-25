'use strict';

// Card 849: boot sweep stops orphan launchers, never the live Camp or its runtime.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');

const LIVE = { packaged: true, appImage: '/home/x/pokecamp/current.AppImage', defaultProfile: true };
const HELD = { reason: 'held', holders: [{ pid: 99, args: 'helper' }] };

const L = (pid, ppid, rest) => ({ pid, ppid, args: '/home/x/pokecamp/' + rest });
const rig = (procs, cmd = {}) => {
  const sig = [], events = [];
  const deps = {
    kill: (pid, s) => sig.push([pid, s]),
    sleep: async () => {},
    readCmdline: (pid) => cmd[pid] ?? (procs.find((p) => p.pid === pid) || {}).args ?? '',
    mountUse: () => null,
    ownPids: [],
    graceMs: 0,
  };
  return { sig, events, deps };
};

test('own runtime (parent of main) and its ancestors are never signalled', async () => {
  const { checkOrphanLaunchers } = loadTs('src/main/campLauncherOrphans.ts');
  const procs = [L(20, 1, 'current.AppImage'), { pid: 30, ppid: 20, args: '/tmp/.mount_x/pokecamp' }, L(10, 1, 'builds/a.AppImage')];
  const r = rig(procs);
  await checkOrphanLaunchers((e) => r.events.push(e), LIVE, () => procs, 30, r.deps);
  assert.deepEqual(r.sig.filter((s) => s[0] === 20 || s[0] === 30), []);
  assert.deepEqual(r.sig.map((s) => s[0]), [10, 10]);
});

test('a reused pid whose cmdline no longer names pokecamp is never signalled', async () => {
  const { checkOrphanLaunchers } = loadTs('src/main/campLauncherOrphans.ts');
  const procs = [L(10, 1, 'builds/a.AppImage'), L(11, 1, 'builds/b.AppImage')];
  const r = rig(procs, { 10: 'sshd' });
  await checkOrphanLaunchers((e) => r.events.push(e), LIVE, () => procs, 5, r.deps);
  assert.deepEqual(r.sig.map((s) => s[0]), [11, 11]);
});

test('two unused orphans get one TERM each and KILL after grace', async () => {
  const { checkOrphanLaunchers } = loadTs('src/main/campLauncherOrphans.ts');
  const procs = [L(10, 1, 'builds/a.AppImage'), L(11, 77, 'builds/b.AppImage'), { pid: 77, ppid: 1, args: 'systemd --user' }];
  const r = rig(procs);
  await checkOrphanLaunchers((e) => r.events.push(e), LIVE, () => procs, 5, r.deps);
  assert.deepEqual(r.sig, [[10, 'SIGTERM'], [11, 'SIGTERM'], [10, 'SIGKILL'], [11, 'SIGKILL']]);
});

test('an orphan whose mount is in use is never signalled, and the reason is logged', async () => {
  const { checkOrphanLaunchers } = loadTs('src/main/campLauncherOrphans.ts');
  const procs = [L(10, 1, 'builds/a.AppImage')];
  const r = rig(procs);
  r.deps.mountUse = () => HELD;
  await checkOrphanLaunchers((e) => r.events.push(e), LIVE, () => procs, 5, r.deps);
  assert.deepEqual(r.sig, []);
  assert.deepEqual(r.events, [{ kind: 'launcher-orphan-skipped', pid: 10, ...HELD }]);
});

test('a mount taken into use during the grace period is not KILLed', async () => {
  const { checkOrphanLaunchers } = loadTs('src/main/campLauncherOrphans.ts');
  const procs = [L(10, 1, 'builds/a.AppImage')];
  const r = rig(procs);
  r.deps.sleep = async () => { r.deps.mountUse = () => HELD; };
  await checkOrphanLaunchers((e) => r.events.push(e), LIVE, () => procs, 5, r.deps);
  assert.deepEqual(r.sig, [[10, 'SIGTERM']]);
});

test('an unpackaged, APPIMAGE-less or other-profile Camp never looks for launchers', async () => {
  const { checkOrphanLaunchers } = loadTs('src/main/campLauncherOrphans.ts');
  for (const other of [{ packaged: false }, { appImage: undefined }, { defaultProfile: false }]) {
    const r = rig([L(10, 1, 'builds/a.AppImage')]);
    let scans = 0;
    await checkOrphanLaunchers((e) => r.events.push(e), { ...LIVE, ...other }, () => { scans++; return [L(10, 1, 'builds/a.AppImage')]; }, 5, r.deps);
    assert.deepEqual([scans, r.sig], [0, []], JSON.stringify(other));
  }
});

// A live mountinfo line: the source is the bare image name, with no path and no pid.
const IMAGE = 'PokeCamp-8c5ef21b983b7c7fb5f857a02a3af8ef28ac5c30.AppImage';
const MOUNT = '/home/x/.cache/camp-tmp/.mount_curren9yriof';
const LINE = `842 51 0:70 / ${MOUNT} ro,nosuid,nodev,relatime shared:796 - fuse.${IMAGE} ${IMAGE} ro,user_id=1000,group_id=1000`;

/** A /proc with the runtime as pid 100 (started at tick 500) beside the given processes. */
function fakeProc(t, procs = {}, mountinfo = [LINE]) {
  const root = makeTempDir(t, 'camp-proc-');
  fs.mkdirSync(path.join(root, 'self'));
  fs.writeFileSync(path.join(root, 'self', 'mountinfo'), mountinfo.join('\n') + '\n');
  const all = { 100: { exe: '/home/x/.local/share/pokecamp/builds/' + IMAGE, start: 500 }, ...procs };
  for (const [pid, p] of Object.entries(all)) {
    const dir = path.join(root, pid);
    fs.mkdirSync(path.join(dir, 'fd'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (a b) ${p.state ?? 'S'} ${'0 '.repeat(18)}${p.start ?? 900} 0\n`);
    fs.writeFileSync(path.join(dir, 'maps'), p.maps ?? '');
    fs.writeFileSync(path.join(dir, 'cmdline'), 'helper\0');
    fs.symlinkSync(p.exe ?? '/usr/bin/node', path.join(dir, 'exe'));
    fs.symlinkSync(p.cwd ?? '/home/x', path.join(dir, 'cwd'));
    if (p.fd) fs.symlinkSync(p.fd, path.join(dir, 'fd', '3'));
    // A file where the folder should be fails to list with an error that is not "gone", as EACCES does.
    if (p.hidden) { fs.rmdirSync(path.join(dir, 'fd')); fs.writeFileSync(path.join(dir, 'fd'), ''); }
  }
  return root;
}

test('mountUse finds the holder by exe, cwd, open file or mapping, listing each mount once', (t) => {
  const { mountUse } = loadTs('src/main/campLauncherOrphans.ts');
  const ways = {
    exe: { exe: MOUNT + '/munder-difflin (deleted)' },
    cwd: { cwd: MOUNT },
    fd: { fd: MOUNT + '/resources/app.asar' },
    maps: { maps: `7f00 r-xp 0 00:46 9 ${MOUNT}/usr/lib/libnotify.so.4\n` },
  };
  for (const [way, proc] of Object.entries(ways)) {
    assert.deepEqual(mountUse(100, fakeProc(t, { 200: proc }, [LINE, LINE])),
      { reason: 'held', holders: [{ pid: 200, args: 'helper' }] }, way);
  }
  // A sibling directory sharing the prefix, and a zombie, hold nothing.
  assert.equal(mountUse(100, fakeProc(t, { 200: { cwd: MOUNT + 'x' }, 201: { state: 'Z', cwd: MOUNT } })), null);
});

test('mountUse refuses when it cannot match exactly one mount', (t) => {
  const { mountUse } = loadTs('src/main/campLauncherOrphans.ts');
  assert.deepEqual(mountUse(100, fakeProc(t, {}, [])), { reason: 'no-mount' });
  assert.deepEqual(mountUse(100, fakeProc(t, {}, [LINE, LINE.replace(MOUNT, MOUNT + '2')])), { reason: 'several-mounts' });
  assert.deepEqual(mountUse(999, fakeProc(t)), { reason: 'unreadable', blind: 0 });
});

test('mountUse refuses on an unreadable process younger than the runtime, not an older one', (t) => {
  const { mountUse } = loadTs('src/main/campLauncherOrphans.ts');
  assert.deepEqual(mountUse(100, fakeProc(t, { 200: { hidden: true, start: 900 } })), { reason: 'unreadable', blind: 1 });
  assert.equal(mountUse(100, fakeProc(t, { 200: { hidden: true, start: 30 } })), null);
});

test('own runtime beside main (setsid -f launch, both adopted by systemd) is never signalled', async () => {
  const { checkOrphanLaunchers } = loadTs('src/main/campLauncherOrphans.ts');
  const img = '/home/x/pokecamp/builds/PokeCamp-a.AppImage';
  const procs = [
    { pid: 77, ppid: 1, args: 'systemd --user' },
    L(20, 77, 'current.AppImage'),
    { pid: 30, ppid: 77, args: '/home/x/.cache/camp-tmp/.mount_x/munder-difflin' },
    L(10, 77, 'current.AppImage'),
  ];
  const r = rig(procs);
  r.deps.ownImage = img;
  r.deps.exeOf = (pid) => (pid === 20 ? img : pid === 10 ? '/home/x/pokecamp/builds/PokeCamp-old.AppImage (deleted)' : '');
  await checkOrphanLaunchers((e) => r.events.push(e), LIVE, () => procs, 30, r.deps);
  assert.deepEqual(r.sig.map((s) => s[0]), [10, 10]);
});
