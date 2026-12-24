#!/usr/bin/env node
'use strict';
// Starts a built Poke Camp image once, before the autobuild moves the launcher onto it (local-build.sh).
// usage: camp-start-check.cjs IMAGE WORKDIR [TIMEOUT_MS]
// exit 0: the hive host came up and the window loaded. 1: it failed to boot. 77: not checked (never a pass).
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BWRAP = '/usr/bin/bwrap';
const exitFailed = 1;
const exitNotChecked = 77;
const defaultTimeoutMs = 2 * 60_000;
const pollMs = 200;
const tailChars = 4096;
// Electron's own report of a throw that no handler of ours saw (a module that fails while loading).
const mainThrew = /A JavaScript error occurred in the main process|Uncaught Exception:/;
// What a live Camp could be reached through: hidden behind empty folders inside the sandbox.
const hidden = ['/home', '/root', '/media', '/mnt', '/run', '/tmp'];

function sandboxArgs(image, work) {
  const home = path.join(work, 'home');
  const userData = path.join(work, 'userData');
  const hive = path.join(work, 'hive');
  const tmp = path.join(work, 'tmp');
  for (const dir of [home, userData, hive, tmp]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ harnessHome: hive, autoUpdate: false, telemetryEnabled: false }));
  // Nothing is inherited: no HIVE_ROOT, AGENT_ID, DISPLAY or socket address of the live Camp.
  const env = {
    PATH: '/usr/local/bin:/usr/bin:/bin', LANG: process.env.LANG || 'C.UTF-8', HOME: home, TMPDIR: tmp,
    APPIMAGE_EXTRACT_AND_RUN: '1', CAMP_E2E_OFFSCREEN: '1', CAMP_START_CHECK: path.join(work, 'result')
  };
  return [
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    ...hidden.filter(dir => fs.existsSync(dir)).flatMap(dir => ['--tmpfs', dir]),
    '--bind', work, work, '--ro-bind', image, image,
    // Own network (the phone port, abstract sockets) and own processes (the orphan launcher reaper reads /proc).
    '--unshare-net', '--unshare-pid', '--unshare-ipc', '--die-with-parent', '--chdir', work,
    '--clearenv', ...Object.entries(env).flatMap(([key, value]) => ['--setenv', key, value]),
    image, '--ozone-platform=headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--user-data-dir=' + userData
  ];
}

/** @returns {Promise<{ code: number, message: string }>} */
function startCheck(image, work, timeoutMs = defaultTimeoutMs) {
  fs.mkdirSync(work, { recursive: true });
  work = fs.realpathSync(work);
  image = fs.realpathSync(image);
  const resultFile = path.join(work, 'result');
  fs.rmSync(resultFile, { force: true });
  return new Promise(resolve => {
    let tail = '';
    let done = false;
    const child = spawn(BWRAP, sandboxArgs(image, work), { stdio: ['ignore', 'pipe', 'pipe'] });
    const report = () => {
      try {
        const text = fs.readFileSync(resultFile, 'utf8');
        return text.endsWith('\n') ? text.trimEnd() : undefined;
      } catch { return undefined; }
    };
    const finish = (code, message) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      // --die-with-parent and the pid namespace take every process of the image with bwrap.
      child.kill('SIGKILL');
      resolve({ code, message: code === 0 ? message : message + '\n' + tail });
    };
    const settle = () => {
      const text = report();
      if (text === 'ok') finish(0, 'start check passed');
      else if (text !== undefined) finish(exitFailed, 'start check failed: ' + text.replace(/^fail /, ''));
      else if (mainThrew.test(tail)) finish(exitFailed, 'start check failed: the main process threw while booting');
      return done;
    };
    const collect = chunk => { tail = (tail + chunk).slice(-tailChars); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const poll = setInterval(settle, pollMs);
    const timer = setTimeout(() => {
      if (!settle()) finish(exitNotChecked, `start not checked: it did not finish within ${timeoutMs / 1000}s`);
    }, timeoutMs);
    child.on('error', error => finish(exitNotChecked, 'start not checked: ' + error.message));
    child.on('close', (status, signal) => {
      if (settle()) return;
      // Killed from outside (memory pressure), or the sandbox itself never came up: nothing was learned.
      const killed = signal !== null || status === 128 + 9 || status === 128 + 15;
      if (killed || /^bwrap: /m.test(tail)) finish(exitNotChecked, 'start not checked: the start was cut short');
      else finish(exitFailed, `start check failed: the app exited with ${status} before it was up`);
    });
  });
}

if (require.main === module) {
  const [image, work, timeoutMs] = process.argv.slice(2);
  if (!image || !work) {
    console.error('usage: camp-start-check.cjs IMAGE WORKDIR [TIMEOUT_MS]');
    process.exit(2);
  }
  startCheck(image, work, timeoutMs ? Number(timeoutMs) : undefined).then(({ code, message }) => {
    console.error(message);
    process.exitCode = code;
  }, error => {
    console.error('start not checked: ' + (error.stack || error));
    process.exitCode = exitNotChecked;
  });
}

module.exports = { startCheck, sandboxArgs };
