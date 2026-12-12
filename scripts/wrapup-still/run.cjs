'use strict';
// Still + bounds guard for the Wrap Up dialog at max content. Usage: node run.cjs <out-dir>
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'wrapup-still-')));
const VIEW = { w: 1000, h: 700 };
fs.mkdirSync(OUT, { recursive: true });

const bundle = path.join(OUT, 'entry.cjs');
execFileSync(path.join(ROOT, 'node_modules/.bin/esbuild'), [
  path.join(__dirname, 'entry.tsx'), '--bundle', '--platform=node', '--jsx=automatic', `--outfile=${bundle}`,
  `--alias:@=${path.join(ROOT, 'src/renderer/src')}`, `--alias:@shared=${path.join(ROOT, 'src/shared')}`,
  '--loader:.css=empty', '--loader:.png=dataurl', '--loader:.svg=dataurl', '--log-level=warning'
], { cwd: ROOT });
// --dump-dom lays the page out in a 0x0 viewport, so the guard pins the dialog's
// viewport-relative sizes to VIEW: a transformed box holds the fixed overlay, and vw
// units become the pixels they would be in a VIEW-sized window.
const markup = execFileSync('node', [bundle], { encoding: 'utf8' })
  .replace(/(\d+(?:\.\d+)?)vw/g, (_, n) => `${(Number(n) * VIEW.w) / 100}px`);

const css = ['tokens.css', 'fonts.css', 'global.css'].map((f) => `<link rel="stylesheet" href="file://${path.join(ROOT, 'src/renderer/src/design', f)}">`).join('');
const guard = `<script>window.addEventListener('load', () => {
  const panel = document.querySelector('div[style*="width:480px"]');
  const p = panel.getBoundingClientRect();
  const bad = [...document.querySelectorAll('button')].filter((b) => { const r = b.getBoundingClientRect(); return r.left < p.left || r.right > p.right || r.bottom > p.bottom; });
  const box = (r) => [r.left, r.right, r.bottom].map(Math.round).join(',');
  document.body.setAttribute('data-rects', box(p) + ' / ' + [...document.querySelectorAll('button')].map((b) => box(b.getBoundingClientRect())).join(' / '));
  document.body.setAttribute('data-guard', bad.length ? 'OVERFLOW ' + bad.map((b) => b.textContent.trim()).join(' | ') : 'INSIDE');
});</script>`;
const page = path.join(OUT, 'page.html');
fs.writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8">${css}</head><body style="margin:0"><div style="position:relative;transform:translateZ(0);width:${VIEW.w}px;height:${VIEW.h}px">${markup}</div>${guard}</body></html>`);

const chrome = ['--headless=new', '--no-sandbox', `--user-data-dir=${path.join(OUT, 'profile')}`, '--allow-file-access-from-files', `--window-size=${VIEW.w},${VIEW.h}`, '--virtual-time-budget=2000'];
execFileSync('google-chrome', [...chrome, `--screenshot=${path.join(OUT, 'wrapup-max.png')}`, `file://${page}`], { stdio: 'ignore' });
const dom = execFileSync('google-chrome', [...chrome, '--dump-dom', `file://${page}`], { encoding: 'utf8' });
const verdict = (dom.match(/data-guard="([^"]*)"/) || [])[1] || 'NO VERDICT';
console.log(`${verdict}\n${path.join(OUT, 'wrapup-max.png')}`);
process.exit(verdict === 'INSIDE' ? 0 : 1);
