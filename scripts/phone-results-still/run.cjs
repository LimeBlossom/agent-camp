// Phone Results tab still: writes PHONE_PAGE to a file with fetch stubbed to a fake /api/state, opens Results, screenshots with headless Chrome.
// usage: node scripts/phone-results-still/run.cjs <repoRoot> <outDir> <tag> <width> <height> [open: reopen|followup|reply|none]
const { execFileSync } = require('node:child_process'); const fs = require('node:fs'); const path = require('node:path');
const [ROOT, OUT, TAG, W, H, OPEN = 'reopen'] = process.argv.slice(2); fs.mkdirSync(OUT, { recursive: true });
const mod = path.join(OUT, 'phonePage.cjs');
execFileSync(path.join(ROOT, 'node_modules/.bin/esbuild'), [path.join(ROOT, 'src/main/phonePage.ts'), '--bundle', '--platform=node', '--format=cjs', '--outfile=' + mod, '--log-level=warning'], { cwd: ROOT });
const { PHONE_PAGE } = require(mod);
const LONG = 'Shipped on tepig/camp-phone-results-actions. ' + 'Phone Results rows now carry Reopen, Make follow-up card and Reply, and all three call the same hive functions the desktop uses, so there is one code path. '.repeat(4) + 'A long unbroken path: /repo/src/main/hiveRework.ts:reopenResultCard_with_a_very_long_identifier_name';
const results = [
  { cardId: 'camp-phone-results-actions', title: 'Phone Results tab: Reopen card, Make follow-up card and Reply on each result, with a title long enough to wrap twice', label: 'check', at: '2026-12-16T07:40:00.000Z', seen: false, text: LONG },
  { cardId: 'task-20261215-short', title: 'Short answer', label: 'answer', at: '2026-12-16T06:10:00.000Z', seen: true, text: 'Yes, merge it.' },
  { cardId: 'task-20261214-mid', title: 'Deflake approved-merge test', label: 'check', at: '2026-12-15T22:00:00.000Z', seen: true, text: 'test/approved-merge.test.cjs: 129 tests, 129 pass, 0 fail.' }
];
const state = { build: '__', agents: [], dormant: [], asks: [], results, feedback: [], backlog: [], projects: [], live: {}, limits: null, reviewWaitCounts: {}, board: '' };
const LABEL = { reopen: 'Reopen', followup: 'Make follow-up card', reply: 'Reply' }[OPEN];
const opener = LABEL ? '<script>setTimeout(function(){var b=[].find.call(document.querySelectorAll("button.pchip"),function(x){return x.textContent===' + JSON.stringify(LABEL) + '});if(b)b.click();},800);</script>' : '';
const page = PHONE_PAGE.replace("var tab = 'floor'", "var tab = 'results'") + opener;
// The sandbox denies Chrome a localhost socket, so the page loads from file:// with fetch answered in-page.
const body = { state: JSON.stringify(state), ok: '{"ok":true}' };
const stub = '<script>var STILL=' + JSON.stringify(body) + ';window.fetch=function(u){var b=String(u).indexOf("/api/state")===0?STILL.state:STILL.ok;return Promise.resolve({status:200,json:function(){return Promise.resolve(JSON.parse(b));}});};</script>';
const html = path.join(OUT, TAG + '.html'); fs.writeFileSync(html, page.replace('<head>', '<head>' + stub));
const png = path.join(OUT, TAG + '.png');
execFileSync('google-chrome', ['--headless=new', '--no-sandbox', '--hide-scrollbars', '--user-data-dir=' + path.join(OUT, 'profile-' + TAG), '--window-size=' + W + ',' + H, '--virtual-time-budget=3000', '--screenshot=' + png, 'file://' + html + '#stilltoken'], { stdio: 'ignore' });
console.log(png);
