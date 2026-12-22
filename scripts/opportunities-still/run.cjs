// OpportunitiesTab still. Usage: node run.cjs <repo> <outDir> <tag> <width> <height> [query, e.g. open=Winter&dark=1&lang=ar]
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const [ROOT, OUT, TAG, W, H, QUERY = ''] = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });
const bundle = path.join(OUT, TAG + '.js');
execFileSync(path.join(ROOT, 'node_modules/.bin/esbuild'), [path.join(__dirname, 'desktop.tsx'), '--bundle', '--platform=browser', '--jsx=automatic', '--outfile=' + bundle, '--alias:@=' + path.join(ROOT, 'src/renderer/src'), '--alias:@shared=' + path.join(ROOT, 'src/shared'), '--define:process.env.NODE_ENV="development"', '--loader:.css=empty', '--loader:.png=dataurl', '--loader:.svg=dataurl', '--log-level=warning'], { cwd: ROOT });
const css = ['tokens.css', 'fonts.css', 'global.css'].map((f) => '<link rel="stylesheet" href="file://' + path.join(ROOT, 'src/renderer/src/design', f) + '">').join('');
const page = path.join(OUT, TAG + '.html');
fs.writeFileSync(page, '<!doctype html><html><head><meta charset="utf-8">' + css + '</head><body style="margin:0"><div id="root"></div><script src="file://' + bundle + '"></script></body></html>');
const png = path.join(OUT, TAG + '.png');
execFileSync('google-chrome', ['--headless=new', '--no-sandbox', '--user-data-dir=' + path.join(OUT, 'profile-' + TAG), '--allow-file-access-from-files', '--window-size=' + W + ',' + H, '--virtual-time-budget=3000', '--screenshot=' + png, 'file://' + page + '?' + QUERY], { stdio: 'ignore' });
console.log(png);
