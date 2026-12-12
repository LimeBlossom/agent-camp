'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const SRC = path.join(__dirname, '..', 'src');
const RELAUNCH_MODULE = path.join('main', 'campRelaunch.ts');

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.(ts|tsx|js|cjs|mjs)$/.test(entry.name) ? [full] : [];
  });
}

// Electron's app.relaunch starts its relauncher helper through Chromium's
// LaunchProcess without allow_new_privs, so the helper and the AppImage it runs
// carry PR_SET_NO_NEW_PRIVS: setuid fusermount fails and the AppImage runtime
// pops "Cannot mount AppImage, please check your FUSE setup" on Lime's desktop.
test('app.relaunch is called only from campRelaunch.ts', () => {
  const offenders = sources(SRC)
    .filter((file) => path.relative(SRC, file) !== RELAUNCH_MODULE)
    .filter((file) => /\.relaunch\s*\(/.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(SRC, file));
  assert.deepEqual(offenders, []);
});

test('a packaged AppImage relaunches through the FUSE-aware launcher, never Electron', () => {
  const { relaunchCamp } = loadTs('src/main/campRelaunch.ts');
  const calls = [];
  relaunchCamp({
    appImage: '/home/u/.local/share/pokecamp/builds/PokeCamp-x.AppImage',
    args: ['--flag'],
    pid: 4242,
    app: { relaunch: () => calls.push('electron') },
    launchAfterExit: async (image, args, pid) => calls.push(['appimage', image, args, pid]),
  });
  assert.deepEqual(calls, [['appimage', '/home/u/.local/share/pokecamp/builds/PokeCamp-x.AppImage', ['--flag'], 4242]]);
});

test('a build that is not an AppImage keeps Electron relaunch', () => {
  const { relaunchCamp } = loadTs('src/main/campRelaunch.ts');
  const calls = [];
  relaunchCamp({
    appImage: undefined,
    args: [],
    pid: 1,
    app: { relaunch: () => calls.push('electron') },
    launchAfterExit: async () => calls.push('appimage'),
  });
  assert.deepEqual(calls, ['electron']);
});

test('launchAppImageAfterExit starts the image only after the old process exits', async (t) => {
  const { launchAppImageAfterExit } = loadTs('src/main/campAppImageLaunch.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-relaunch-'));
  t.after(() => rmTree(dir));
  const marker = path.join(dir, 'started.txt');
  const stub = path.join(dir, 'Stub.AppImage');
  fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$@" > "${marker}.tmp" && mv "${marker}.tmp" "${marker}"\n`, { mode: 0o755 });

  const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { old.kill('SIGKILL'); } catch { /* already gone */ } });
  await new Promise((resolve) => old.once('spawn', resolve));

const priorTmp = process.env.TMPDIR;
  process.env.TMPDIR = dir; // the launcher's stderr folder lands in tmpdir(); keep it inside dir so it is removed
  const launched = launchAppImageAfterExit(stub, ['a b', '$HOME'], old.pid);
  if (priorTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = priorTmp;
  await launched;
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(fs.existsSync(marker), false, 'the image started while the old Camp was still alive');

  old.kill('SIGTERM');
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fs.readFileSync(marker, 'utf8'), 'a b\n$HOME\n');
});
