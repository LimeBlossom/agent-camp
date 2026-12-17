'use strict';
// Prints the Merge Queue column's layout numbers. Usage: NODE_PATH=<root>/node_modules node measure.cjs <root> <out> <w> <h> <cards>
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const [ROOT, OUT, W, H, N] = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });
const bundle = path.join(OUT, 'm.js');
execFileSync(path.join(ROOT, 'node_modules/.bin/esbuild'), [path.join(__dirname, 'entry.tsx'), '--bundle', '--platform=browser', '--jsx=automatic', '--outfile=' + bundle, '--alias:@=' + path.join(ROOT, 'src/renderer/src'), '--alias:@shared=' + path.join(ROOT, 'src/shared'), '--define:process.env.NODE_ENV="development"', '--loader:.css=empty', '--loader:.png=dataurl', '--loader:.svg=dataurl', '--log-level=warning'], { cwd: ROOT });
const css = ['tokens.css', 'fonts.css', 'global.css'].map((f) => '<link rel="stylesheet" href="file://' + path.join(ROOT, 'src/renderer/src/design', f) + '">').join('');
const page = path.join(OUT, 'm.html');
fs.writeFileSync(page, '<!doctype html><html><head><meta charset="utf-8">' + css + '</head><body style="margin:0"><div id="root"></div><script src="file://' + bundle + '"></script></body></html>');
const dom = execFileSync('google-chrome', ['--headless=new', '--no-sandbox', '--user-data-dir=' + path.join(OUT, 'profile-m'), '--allow-file-access-from-files', '--window-size=' + W + ',' + H, '--virtual-time-budget=4000', '--dump-dom', 'file://' + page + '?n=' + N], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
const raw = (/<pre id="measure">([^<]*)<\/pre>/.exec(dom) || [, 'no measurement'])[1].replace(/&quot;/g, '"');
const v = JSON.parse(raw);
console.log(raw);
console.log(v.columnScrollH > v.columnH ? 'OVERFLOW: merge column content ' + v.columnScrollH + 'px runs past the ' + v.columnH + 'px column; strip ' + v.stripH + 'px' : 'OK: merge column content fits the column; strip ' + v.stripH + 'px is capped');
