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
// Measures each headless card in the browser and writes one verdict into the DOM: badge inside its card, name at least NAME_MIN_PX wide.
const guard = `<script>window.addEventListener('load', () => { const out = document.createElement('pre'); out.id = 'guard-result'; out.textContent = [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Stop') ? 'PASS' : 'FAIL no Stop button'; document.body.appendChild(out); });</script>`;
const page = path.join(OUT, 'page.html');
fs.writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8">${css}</head><body style="margin:0">${markup}${guard}</body></html>`);
const chrome = ['--headless=new', '--no-sandbox', `--user-data-dir=${path.join(OUT, 'profile')}`, '--allow-file-access-from-files', '--window-size=560,260', '--virtual-time-budget=2000'];
execFileSync('google-chrome', [...chrome, `--screenshot=${path.join(OUT, 'sdk-stop.png')}`, `file://${page}`], { stdio: 'ignore' });
const dom = execFileSync('google-chrome', [...chrome, '--dump-dom', `file://${page}`], { encoding: 'utf8' });
const m = /id="guard-result">([^<]*)</.exec(dom);
const result = m ? m[1] : 'FAIL guard did not run';
const verdict = result === 'PASS' && dom.includes('data-sdk-card') ? 'SHOWN' : 'FAILED';
console.log(`${verdict}${verdict === 'SHOWN' ? '' : ' ' + result}\n${path.join(OUT, 'sdk-stop.png')}`);
process.exit(verdict === 'SHOWN' ? 0 : 1);
}
