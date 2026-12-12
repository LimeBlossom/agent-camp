'use strict';
// Still + bounds guard for the agent strip's headless cards at every SDK badge label and a long name.
// Usage: node run.cjs <out-dir>. Exits 1 if any badge's right edge passes its card's, or a name is clipped below its minimum.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'strip-still-')));
const NAME_MIN_PX = 90;
fs.mkdirSync(OUT, { recursive: true });
const bundle = path.join(OUT, 'entry.cjs');
// Browser-only components the still never draws (the boss's voice toggle and cost HUD) resolve to a stub.
const stubBoss = {
  name: 'stub-boss',
  setup(b) { b.onResolve({ filter: /(RealtimeMichaelToggle|realtime\/CostHud)$/ }, () => ({ path: path.join(__dirname, 'stub.tsx') })); }
};
require(path.join(ROOT, 'node_modules/esbuild')).build({
  entryPoints: [path.join(__dirname, 'entry.tsx')], bundle: true, platform: 'node', jsx: 'automatic', outfile: bundle,
  alias: { '@': path.join(ROOT, 'src/renderer/src'), '@shared': path.join(ROOT, 'src/shared') },
  loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl', '.tmj': 'text' }, logLevel: 'warning', plugins: [stubBoss]
}).then(render).catch((e) => { console.error(e); process.exit(1); });
function render() {
const markup = execFileSync('node', ['-e', 'globalThis.self = globalThis; require(process.argv[1])', bundle], { encoding: 'utf8' });
const css = ['tokens.css', 'fonts.css', 'global.css'].map((f) => `<link rel="stylesheet" href="file://${path.join(ROOT, 'src/renderer/src/design', f)}">`).join('');
const guard = `<script>window.addEventListener('load', () => {
  const bad = [];
  const cards = document.querySelectorAll('[data-strip-card]');
  if (cards.length === 0) bad.push('no strip cards rendered');
  cards.forEach((c) => {
    const box = c.firstElementChild.getBoundingClientRect();
    const badge = c.querySelector('[data-badge]');
    const name = c.querySelector('[data-agent-name]');
    if (!badge) bad.push('badge not found');
    if (!name) bad.push('name not found');
    if (badge && badge.getBoundingClientRect().right > box.right) bad.push('badge ' + badge.title + ' passes card edge');
    if (name && name.getBoundingClientRect().width < ${NAME_MIN_PX}) bad.push('name ' + name.textContent + ' is ' + Math.round(name.getBoundingClientRect().width) + 'px');
  });
  // The real strip (with onRename) draws names in the editor; the marker must still be found there. Its badge reads
  // "working" (no SDK state in a static render), so only presence and the badge edge are guarded, not the SDK name minimum.
  const real = document.querySelectorAll('[data-real-strip] [data-agent-name]');
  if (real.length !== 2) bad.push('real strip rendered ' + real.length + ' names, expected 2');
  document.querySelectorAll('[data-real-strip] [data-badge]').forEach((b) => {
    const card = b.closest('[draggable]');
    if (card && b.getBoundingClientRect().right > card.getBoundingClientRect().right) bad.push('real strip badge passes card edge');
  });
  document.body.setAttribute('data-guard', bad.length ? 'OVERFLOW ' + bad.join(' | ') : 'INSIDE');
});</script>`;
const page = path.join(OUT, 'page.html');
fs.writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8">${css}</head><body style="margin:0">${markup}${guard}</body></html>`);
const chrome = ['--headless=new', '--no-sandbox', `--user-data-dir=${path.join(OUT, 'profile')}`, '--allow-file-access-from-files', '--window-size=520,420', '--virtual-time-budget=2000'];
execFileSync('google-chrome', [...chrome, `--screenshot=${path.join(OUT, 'strip-max.png')}`, `file://${page}`], { stdio: 'ignore' });
const dom = execFileSync('google-chrome', [...chrome, '--dump-dom', `file://${page}`], { encoding: 'utf8' });
const verdict = (dom.match(/data-guard="([^"]*)"/) || [])[1] || 'NO VERDICT';
console.log(`${verdict}\n${path.join(OUT, 'strip-max.png')}`);
process.exit(verdict === 'INSIDE' ? 0 : 1);
}
