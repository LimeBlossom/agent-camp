'use strict';
// Still of the title-bar Claude chip fed by the live cc-usage cache (card 2414).
// Reads limits with the real main-side reader, bundles the real chip for the browser with
// window.cth.claudeLimits stubbed to that reading, and screenshots it with headless Chrome.
// Usage (from the repo root): node scripts/claude-chip-still/run.cjs <out.png>
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');

const CHROME_ENV = 'CHROME_BIN';
const CHROME_NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome'];

// CHROME_BIN wins; otherwise the first browser name found on PATH.
function resolveChrome() {
  const fromEnv = process.env[CHROME_ENV];
  if (fromEnv) return fromEnv;
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of CHROME_NAMES) {
      const candidate = path.join(dir, name);
      try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* next */ }
    }
  }
  throw new Error(`No Chrome found: set ${CHROME_ENV} or put one of ${CHROME_NAMES.join(', ')} on PATH`);
}

const root = path.resolve(__dirname, '../..');
const out = path.resolve(process.argv[2] || 'claude-chip.png');
const electron = require.resolve('electron', { paths: [root] });
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { ipcMain: { handle() {} } } };
const loadTs = require(path.join(root, 'test-support/load-ts.cjs'));
const limits = loadTs('src/main/claudeLimits.ts').readClaudeLimits();

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-chip-still-'));
const bundle = path.join(work, 'chip.js');
execFileSync(path.join(root, 'node_modules/.bin/esbuild'), [
  path.join(__dirname, 'entry.tsx'), '--bundle', '--platform=browser', '--jsx=automatic',
  `--alias:@=${path.join(root, 'src/renderer/src')}`, `--alias:@shared=${path.join(root, 'src/shared')}`,
  '--loader:.css=empty', '--loader:.png=dataurl', '--loader:.svg=dataurl',
  '--define:process.env.NODE_ENV="production"', `--outfile=${bundle}`
], { cwd: root, stdio: 'inherit' });
const css = path.join(root, 'src/renderer/src/design/global.css');
fs.writeFileSync(path.join(work, 'page.html'), `<!doctype html><html><head><link rel="stylesheet" href="${pathToFileURL(css).href}"></head><body style="margin:0">
<div id="root"></div>
<script>window.cth = { claudeLimits: () => Promise.resolve(${JSON.stringify(limits)}) };</script>
<script src="chip.js"></script></body></html>`);
execFileSync(resolveChrome(), ['--headless=new', '--no-sandbox', `--user-data-dir=${path.join(work, 'profile')}`,
  '--allow-file-access-from-files', '--hide-scrollbars', '--window-size=640,48', '--virtual-time-budget=2000',
  `--screenshot=${out}`, pathToFileURL(path.join(work, 'page.html')).href], { stdio: 'inherit' });
console.log(JSON.stringify(limits.sevenDayFable), '->', out);
