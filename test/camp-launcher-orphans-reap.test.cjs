'use strict';

// Card 849: boot sweep stops orphan launchers, never the live Camp or its runtime.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const L = (pid, ppid, rest) => ({ pid, ppid, args: '/home/x/pokecamp/' + rest });
const rig = (procs, cmd = {}) => {
  const sig = [], events = [];
  const deps = {
    kill: (pid, s) => sig.push([pid, s]),
    sleep: async () => {},
    readCmdline: (pid) => cmd[pid] ?? (procs.find((p) => p.pid === pid) || {}).args ?? '',
    holdersOf: () => [],
    ownPids: [],
    graceMs: 0,
  };
  return { sig, events, deps };
};

test('own runtime (parent of main) and its ancestors are never signalled', async () => {
  const { checkOrphanLaunchers } = loadTs('src/main/campLauncherOrphans.ts');
  const procs = [L(20, 1, 'current.AppImage'), { pid: 30, ppid: 20, args: '/tmp/.mount_x/pokecamp' }, L(10, 1, 'builds/a.AppImage')];
  const r = rig(procs);
  await checkOrphanLaunchers((e) => r.events.push(e), () => procs, 30, r.deps);
  assert.deepEqual(r.sig.filter((s) => s[0] === 20 || s[0] === 30), []);
  assert.deepEqual(r.sig.map((s) => s[0]), [10, 10]);
});

test('a reused pid whose cmdline no longer names pokecamp is never signalled', async () => {
  const { checkOrphanLaunchers } = loadTs('src/main/campLauncherOrphans.ts');
  const procs = [L(10, 1, 'builds/a.AppImage'), L(11, 1, 'builds/b.AppImage')];
  const r = rig(procs, { 10: 'sshd' });
  await checkOrphanLaunchers((e) => r.events.push(e), () => procs, 5, r.deps);
  assert.deepEqual(r.sig.map((s) => s[0]), [11, 11]);
});

test('two orphans get one TERM each, KILL after grace, and holders are logged', async () => {
  const { checkOrphanLaunchers } = loadTs('src/main/campLauncherOrphans.ts');
  const procs = [L(10, 1, 'builds/a.AppImage'), L(11, 77, 'builds/b.AppImage'), { pid: 77, ppid: 1, args: 'systemd --user' }];
  const r = rig(procs);
  r.deps.holdersOf = (pid) => (pid === 10 ? [{ pid: 99, args: 'helper' }] : []);
  await checkOrphanLaunchers((e) => r.events.push(e), () => procs, 5, r.deps);
  assert.deepEqual(r.sig.filter((s) => s[1] === 'SIGTERM').map((s) => s[0]), [10, 11]);
  assert.deepEqual(r.sig.filter((s) => s[1] === 'SIGKILL').map((s) => s[0]), [10, 11]);
  assert.deepEqual(r.events.find((e) => e.kind === 'launcher-orphan-holders').holders, [{ pid: 99, args: 'helper' }]);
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
  await checkOrphanLaunchers((e) => r.events.push(e), () => procs, 30, r.deps);
  assert.deepEqual(r.sig.map((s) => s[0]), [10, 10]);
});
