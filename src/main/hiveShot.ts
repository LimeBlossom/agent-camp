/**
 * `<hive>/bin/runtime/hive-shot <url|file> <out.png> [--width N] [--height N] [--scale N] [--wait-ms N]`:
 * a PNG still of a web page (a Camp page URL or an HTML file) at a given viewport, for jailed
 * workers. Headless Chrome run with its own sandbox (needs CLONE_NEWPID, refused in the jail)
 * fails at launch, and one that finds the host D-Bus or a display can stall, so this runs it
 * with --no-sandbox, a throwaway profile as HOME and the display and bus variables removed.
 * The run ends when Chrome reports the file written (its shutdown can outlast the shot under
 * load, so it is killed then); a launch that hangs is retried. Prints one JSON line:
 * {ok:true,path,bytes,width,height} and exits 0, or {ok:false,reason} and exits 1; 2 misuse.
 * Env: HIVE_SHOT_BROWSER picks the browser, HIVE_SHOT_ATTEMPT_MS the per-attempt limit.
 */
export const HIVE_SHOT_CJS = `'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const USAGE = 'usage: hive-shot <url|file> <out.png> [--width N] [--height N] [--scale N] [--wait-ms N]';
const DEFAULTS = { width: 390, height: 844, scale: 1, 'wait-ms': 1000 };
const ATTEMPTS = 3;
const ATTEMPT_MS = Number(process.env.HIVE_SHOT_ATTEMPT_MS) || 30000;
const BROWSERS = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IHDR_END = 24;
const WRITTEN = /bytes written to file/;
function misuse(text) { process.stderr.write(text + '\\n' + USAGE + '\\n'); process.exit(2); }
function finish(ok, fields) { process.stdout.write(JSON.stringify({ ok, ...fields }) + '\\n'); process.exit(ok ? 0 : 1); }

const positional = [];
const opts = { ...DEFAULTS };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const m = /^--([a-z-]+)$/.exec(argv[i]);
  if (!m) { positional.push(argv[i]); continue; }
  if (!(m[1] in DEFAULTS)) misuse('hive-shot: unknown option ' + argv[i]);
  const v = Number(argv[++i]);
  if (!(v > 0)) misuse('hive-shot: ' + argv[i - 1] + ' needs a positive number');
  opts[m[1]] = v;
}
if (positional.length !== 2) misuse('hive-shot: give a page and an output path');
const [page, outArg] = positional;
let url;
if (/^[a-z][a-z0-9+.-]*:/i.test(page)) url = page;
else if (fs.existsSync(page)) url = pathToFileURL(path.resolve(page)).href;
else misuse('hive-shot: no such file ' + page);
const out = path.resolve(outArg);
const browser = process.env.HIVE_SHOT_BROWSER || BROWSERS.find((p) => fs.existsSync(p));
if (!browser) finish(false, { reason: 'hive-shot: no Chrome or Chromium found; set HIVE_SHOT_BROWSER' });
fs.mkdirSync(path.dirname(out), { recursive: true });

// Outside the per-attempt profile so Chrome's fontconfig cache survives; only our own 0700 directory is trusted.
function fontCache() {
  const uid = process.getuid ? process.getuid() : 0;
  const dir = path.join(os.tmpdir(), 'hive-shot-fontcache-' + uid);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (st.isDirectory() && st.uid === uid) return dir;
  } catch { /* fall through to a per-attempt cache */ }
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hive-shot-'));
}

// Chrome's SingletonSocket lives in the profile (and in a com.google.Chrome.* folder under its TMPDIR, which attempt() points at the profile) and a unix socket path tops out near 108 bytes, so a long TMPDIR needs a short profile root.
const SHORT_ROOT_MAX = 40;
function profileRoot() {
  const tmp = os.tmpdir();
  if (tmp.length <= SHORT_ROOT_MAX) return tmp;
  try { fs.accessSync('/tmp', fs.constants.W_OK); return '/tmp'; } catch { return tmp; }
}

function attempt() {
  return new Promise((resolve) => {
    const profile = fs.mkdtempSync(path.join(profileRoot(), 'hive-shot-'));
    const env = { ...process.env, HOME: profile, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: fontCache(), TMPDIR: profile };
    for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']) delete env[key];
    fs.rmSync(out, { force: true });
    const child = spawn(browser, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + profile,
      '--disable-background-networking', '--disable-component-update', '--disable-extensions',
      '--disable-sync', '--disable-crash-reporter', '--mute-audio', '--hide-scrollbars',
      '--window-size=' + opts.width + ',' + opts.height, '--force-device-scale-factor=' + opts.scale,
      '--virtual-time-budget=' + opts['wait-ms'], '--screenshot=' + out, url],
      { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let log = '', outcome = null;
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } };
    const decide = (result) => { if (outcome) return; outcome = result; clearTimeout(timer); killGroup(); };
    const timer = setTimeout(() => decide({ hung: true }), ATTEMPT_MS);
    const read = (s) => { log += s; if (WRITTEN.test(log)) decide({ written: true }); };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    const settle = () => {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      resolve({ ...outcome, log: log.slice(-1500) });
    };
    child.on('error', (err) => { if (!outcome) outcome = { error: err.message }; settle(); });
    child.on('close', (code) => { if (!outcome) outcome = { exited: code }; settle(); });
  });
}

function pngSize() {
  if (!fs.existsSync(out)) return null;
  const buf = fs.readFileSync(out);
  if (buf.length < IHDR_END || !buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null;
  return { bytes: buf.length, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

(async () => {
  let last;
  for (let n = 1; n <= ATTEMPTS; n++) {
    last = await attempt();
    const png = pngSize();
    if (png) finish(true, { path: out, ...png });
  }
  finish(false, { reason: 'hive-shot: no PNG from ' + browser + ' (' + (last.hung ? 'hung ' + ATTEMPTS + ' times' : last.error || 'exit ' + last.exited) + '): ' + last.log });
})();
`;
