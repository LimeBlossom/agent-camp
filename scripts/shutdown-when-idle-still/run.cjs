'use strict';
// Stills of the shut-down-when-idle controls: the idle title-bar buttons and the pending shutdown banner.
// Usage: node run.cjs <out-dir>. Bundles entry.tsx with esbuild and screenshots it with headless Chrome.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'shutdown-still-')));
const VIEW = { w: 1000, h: 200 };
fs.mkdirSync(OUT, { recursive: true });

const bundle = path.join(OUT, 'entry.js');
execFileSync(path.join(ROOT, 'node_modules/.bin/esbuild'), [
  path.join(__dirname, 'entry.tsx'), '--bundle', '--platform=browser', '--jsx=automatic', `--outfile=${bundle}`,
  `--alias:@=${path.join(ROOT, 'src/renderer/src')}`, `--alias:@shared=${path.join(ROOT, 'src/shared')}`,
  '--define:process.env.NODE_ENV="development"', '--loader:.css=empty', '--loader:.png=dataurl', '--loader:.svg=dataurl', '--log-level=warning'
], { cwd: ROOT });

const css = ['tokens.css', 'fonts.css', 'global.css'].map((f) => `<link rel="stylesheet" href="file://${path.join(ROOT, 'src/renderer/src/design', f)}">`).join('');
const chrome = ['--headless=new', '--no-sandbox', `--user-data-dir=${path.join(OUT, 'profile')}`, '--allow-file-access-from-files', `--window-size=${VIEW.w},${VIEW.h}`, '--virtual-time-budget=3000'];
const shots = [];
for (const mode of ['idle', 'pending']) {
  const page = path.join(OUT, `${mode}.html`);
  fs.writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8">${css}</head><body style="margin:0"><div id="root"></div><script src="file://${bundle}"></script></body></html>`);
  const png = path.join(OUT, `shutdown-when-idle-${mode}.png`);
  execFileSync('google-chrome', [...chrome, `--screenshot=${png}`, `file://${page}?mode=${mode}`], { stdio: 'ignore' });
  shots.push(png);
}
console.log(shots.join('\n'));
