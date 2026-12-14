'use strict';

// Card 1146: the relaunch script reaps the old AppImage runtime, and the orphan scan reads real shapes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return fn(); };

test('runtimePidToReap only picks a parent whose cmdline names the image', () => {
  const { runtimePidToReap } = loadTs('src/main/campAppImageLaunch.ts');
  const img = '/h/pokecamp/current.AppImage';
  assert.equal(runtimePidToReap(img, 50, () => img + ' --x'), 50);
  assert.equal(runtimePidToReap(img, 50, () => '/usr/bin/bash'), 0);
  assert.equal(runtimePidToReap(img, 1, () => img), 0);
  assert.equal(runtimePidToReap(img, 50, () => { throw new Error('gone'); }), 0);
});

test('relaunch script terminates the lingering old runtime after the main exits, then execs the new build', async () => {
  const { afterExitArgv } = loadTs('src/main/campAppImageLaunch.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l1146-'));
  const image = path.join(dir, 'pokecamp-img.sh');
  const marker = path.join(dir, 'started');
  fs.writeFileSync(image, '#!/bin/bash\nif [ "$1" = hold ]; then sleep 60; else echo "$@" > ' + marker + '; fi\n', { mode: 0o755 });
  const runtime = spawn(image, ['hold'], { stdio: 'ignore' });
  const main = spawn('sleep', ['1'], { stdio: 'ignore' });
  try {
    assert.ok(alive(runtime.pid));
    const script = spawn('/bin/bash', afterExitArgv(image, ['go'], main.pid, runtime.pid), { stdio: 'ignore' });
    const code = await new Promise((res) => script.on('exit', res));
    assert.equal(code, 0);
    assert.ok(await until(() => !alive(runtime.pid) || runtime.exitCode !== null || runtime.signalCode !== null), 'old runtime still alive');
    assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'go');
  } finally { runtime.kill('SIGKILL'); main.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a reused runtime pid with an unrelated cmdline is left alone', async () => {
  const { afterExitArgv } = loadTs('src/main/campAppImageLaunch.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l1146-'));
  const image = path.join(dir, 'img.sh');
  fs.writeFileSync(image, '#!/bin/bash\ntrue\n', { mode: 0o755 });
  const other = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    const script = spawn('/bin/bash', afterExitArgv(image, [], 999999, other.pid), { stdio: 'ignore' });
    await new Promise((res) => script.on('exit', res));
    assert.ok(alive(other.pid));
  } finally { other.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('findOrphanLaunchers: ppid, selfPid, regex and AppImage mount children', () => {
  const { findOrphanLaunchers, readProcs } = loadTs('src/main/campLauncherOrphans.ts');
  const procs = [
    { pid: 1, ppid: 0, args: '/sbin/init' },
    { pid: 10, ppid: 1, args: '/home/x/pokecamp/current.AppImage --camp-restart-token t' },
    { pid: 11, ppid: 1, args: '/home/x/pokecamp/builds/PokeCamp-37b31aaea.AppImage' },
    { pid: 12, ppid: 10, args: '/home/x/pokecamp/current.AppImage child' },
    { pid: 13, ppid: 1, args: '/tmp/.mount_curren0q6wIJ/pokecamp --type=zygote' },
    { pid: 14, ppid: 1, args: '/home/x/other/current.AppImage' },
    { pid: 15, ppid: 1, args: '/home/x/pokecamp/current.AppImage' },
  ];
  assert.deepEqual(findOrphanLaunchers(procs, 15).map((p) => p.pid), [10, 11]);
  assert.deepEqual(findOrphanLaunchers(procs, 0).map((p) => p.pid), [10, 11, 15]);
  const real = readProcs();
  const me = real.find((p) => p.pid === process.pid);
  assert.ok(me && me.ppid === process.ppid && me.args.includes('node'));
});
