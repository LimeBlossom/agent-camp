'use strict';
// Still + overflow guard for SdkTranscriptView at a full buffer (200 entries, 1500-char clips, long unbroken tool names/results).
// Usage: node run.cjs <out-dir>. Exits 1 if any entry's box passes the panel's right edge or the scroller has horizontal overflow.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '..');
const OUT = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-still-')));
const WIDTHS = [420, 700];
fs.mkdirSync(OUT, { recursive: true });
const bundle = path.join(OUT, 'entry.js');
require(path.join(ROOT, 'node_modules/esbuild')).build({
  entryPoints: [path.join(__dirname, 'entry.tsx')], bundle: true, platform: 'browser', jsx: 'automatic', outfile: bundle,
  alias: { '@': path.join(ROOT, 'src/renderer/src'), '@shared': path.join(ROOT, 'src/shared') },
  loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' }, logLevel: 'warning', define: { 'process.env.NODE_ENV': '"production"' }
}).then(run).catch((e) => { console.error(e); process.exit(1); });
function run() {
  const css = ['tokens.css', 'fonts.css', 'global.css'].map((f) => '<link rel="stylesheet" href="file://' + path.join(ROOT, 'src/renderer/src/design', f) + '">').join('');
  const guard = '<script>window.addEventListener("load", () => setTimeout(() => {' +
    'const problems = []; const panel = document.getElementById("panel"); const p = panel.getBoundingClientRect();' +
    'const scroller = panel.querySelector("div[aria-label] > div:nth-child(2)");' +
    'if (!scroller) problems.push("no scroller");' +
    'else { if (scroller.scrollWidth > scroller.clientWidth + 0.5) problems.push("horizontal overflow " + scroller.scrollWidth + ">" + scroller.clientWidth);' +
    ' const s = scroller.getBoundingClientRect(); if (s.right > p.right + 0.5 || s.left < p.left - 0.5) problems.push("scroller outside panel");' +
    ' if (s.height > 361) problems.push("scroller taller than cap " + s.height);' +
    ' scroller.querySelectorAll(":scope > div").forEach((e) => { const r = e.getBoundingClientRect(); if (r.right > s.right + 0.5) problems.push("entry past scroller"); }); }' +
    'const out = document.createElement("pre"); out.id = "guard-result"; out.textContent = problems.length ? "FAIL " + problems.join(" | ") : "PASS"; document.body.appendChild(out);' +
    '}, 300));</script>';
  let failed = false; const shots = [];
  for (const [mode, w] of WIDTHS.flatMap((x) => [['max', x], ['typical', x]])) {
    const page = path.join(OUT, 'page-' + mode + '-' + w + '.html');
    fs.writeFileSync(page, '<!doctype html><html><head><meta charset="utf-8">' + css + '</head><body style="margin:0"><div id="root"></div><script src="entry.js"></script>' + guard + '</body></html>');
    const url = 'file://' + page + '?w=' + w + '&mode=' + mode;
    const chrome = ['--headless=new', '--no-sandbox', '--user-data-dir=' + path.join(OUT, 'profile'), '--allow-file-access-from-files', '--window-size=' + (w + 40) + ',520', '--virtual-time-budget=3000'];
    const png = path.join(OUT, 'sdk-transcript-' + mode + '-' + w + '.png');
    execFileSync('google-chrome', [...chrome, '--screenshot=' + png, url], { stdio: 'ignore' });
    const dom = execFileSync('google-chrome', [...chrome, '--dump-dom', url], { encoding: 'utf8' });
    const m = /id="guard-result">([^<]*)</.exec(dom);
    const result = m ? m[1] : 'FAIL guard did not run';
    console.log(mode + ' ' + w + 'px: ' + result + ' ' + png);
    if (result !== 'PASS') failed = true;
  }
  process.exit(failed ? 1 : 0);
}
