'use strict';
// Stills of the kanban board, desktop (1440x900) and phone, for one source tree.
// Usage: node run.cjs <tree> <out-dir> <label>. <tree> is a checkout whose src/ is drawn (before: a commit without the
// Review column, after: one with it). The fixture cards are the same for both. Exits 1 if the page draws no cards.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const TREE = path.resolve(process.argv[2]);
const OUT = path.resolve(process.argv[3]);
const LABEL = process.argv[4] || 'still';
const DESKTOP = '1440,900';
const PHONE = '390,844';
fs.mkdirSync(OUT, { recursive: true });

const ago = (m) => new Date(Date.UTC(2026, 11, 10, 6, 0) - m * 60000).toISOString();
const card = (id, title, status, extra = {}) => ({ id, title, status, assignee: 'bulbasaur-muek49ok', project: 'PokeCamp', priority: 'medium', createdAt: ago(600), startedAt: ago(300), updatedAt: ago(5), dependsOn: [], ...extra });
const TASKS = [
  card('t1', 'Queue priority for suites', 'todo', { assignee: '', startedAt: '' }),
  card('t2', 'Friction ledger', 'doing'),
  card('t3', 'Broker cooldown only when others wait', 'doing', { review: { head: 'abc1234', requestedAt: ago(20) } }),
  card('t4', 'Gate flake rerun', 'doing', { verifying: { head: 'def5678', since: ago(8) } }),
  card('t5', 'Multi reviewer routing', 'doing', { approveAction: { kind: 'merge', askedAt: ago(40) } }),
  card('t6', 'Swap usage report', 'doing', { dependsOn: ['t2'] }),
  card('t7', 'Explore helper trial', 'blocked'),
  card('t8', 'Abort parallel baseline', 'done', { doneAt: ago(60) })
];

const bundle = path.join(OUT, 'entry.js');
const stubBoss = { name: 'stub-boss', setup(b) { b.onResolve({ filter: /(RealtimeMichaelToggle|realtime\/CostHud)$/ }, () => ({ path: path.join(__dirname, 'stub.tsx') })); } };
require(path.join(TREE, 'node_modules/esbuild')).build({
  entryPoints: [path.join(__dirname, 'entry.tsx')], bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', outfile: bundle,
  alias: { '@': path.join(TREE, 'src/renderer/src'), '@shared': path.join(TREE, 'src/shared') },
  nodePaths: [path.join(TREE, 'node_modules')], absWorkingDir: TREE,
  loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl', '.tmj': 'text' }, logLevel: 'warning', plugins: [stubBoss]
}).then(render).catch((e) => { console.error(e); process.exit(1); });

function shot(page, size, name, extra = [], hash = '') {
  const chrome = ['--headless=new', '--no-sandbox', '--user-data-dir=' + path.join(OUT, 'profile'), '--allow-file-access-from-files', '--window-size=' + size, '--virtual-time-budget=4000'];
  const png = path.join(OUT, LABEL + '-' + name + '.png');
  execFileSync('google-chrome', [...chrome, ...extra, '--screenshot=' + png, 'file://' + page + hash], { stdio: 'ignore' });
  const dom = execFileSync('google-chrome', [...chrome, ...extra, '--dump-dom', 'file://' + page + hash], { encoding: 'utf8' });
  return { png, dom };
}

function render() {
  const css = ['tokens.css', 'fonts.css', 'global.css'].map((f) => '<link rel="stylesheet" href="file://' + path.join(TREE, 'src/renderer/src/design', f) + '">').join('');
  const desktop = path.join(OUT, LABEL + '-desktop.html');
  fs.writeFileSync(desktop, '<!doctype html><html><head><meta charset="utf-8">' + css + '</head><body style="margin:0"><div id="root" style="height:900px"></div><script>window.__TASKS__=' + JSON.stringify(TASKS) + ';</script><script src="file://' + bundle + '"></script></body></html>');
  const d = shot(desktop, DESKTOP, 'desktop');
  const cols = (d.dom.match(/data-column|kanban-col/g) || []).length;
  const titles = TASKS.filter((t) => d.dom.includes(t.title)).length;
  if (titles < 6) { console.error('desktop drew ' + titles + ' of ' + TASKS.length + ' cards'); process.exit(1); }

  // The phone page's own /api/state reply, built with the tree's real functions, served by a fetch stub.
  const loadTs = require(path.join(TREE, 'test-support/load-ts.cjs'));
  const { cardColumn } = loadTs('src/shared/waitingOn.ts');
  const { phoneTasksPanel, phoneTasksView } = loadTs('src/main/phone.ts');
  const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');
  const entries = TASKS.map((t) => ({ id: t.id, title: t.title, status: cardColumn(t, TASKS), assignee: t.assignee, project: t.project, priority: t.priority, createdAt: t.createdAt, startedAt: t.startedAt, doneAt: t.doneAt || '', updatedAt: t.updatedAt, waitingOn: '' }));
  const panel = phoneTasksPanel(entries, phoneTasksView(null));
  const state = { agents: [], dormant: [], asks: [], results: [], backlog: [], projects: [], live: true, limits: [], feedback: [], build: '', restartPending: null, ...panel };
  const fake = '<script>window.fetch=function(){return Promise.resolve({status:200,json:function(){return Promise.resolve(' + JSON.stringify(state) + ')}})};' +
    'window.addEventListener("load",function(){setTimeout(function(){var b=document.querySelector("nav button[data-tab=tasks]");if(b)b.click();},300);});</script>';
  const phone = path.join(OUT, LABEL + '-phone.html');
  fs.writeFileSync(phone, PHONE_PAGE.replace('<script>', fake + '<script>'));
  const p = shot(phone, PHONE, 'phone', ['--force-device-scale-factor=2'], '#tok');
  // The page's fake state also sits in the markup as JSON, so count the titles the page drew into its list.
  const phoneHits = TASKS.filter((t) => p.dom.includes('>' + t.title + '<')).length;
  if (phoneHits < 4) { console.error('phone drew ' + phoneHits + ' of ' + TASKS.length + ' cards'); process.exit(1); }
  console.log(LABEL + ': desktop cards ' + titles + ', phone cards ' + phoneHits + '\n' + d.png + '\n' + p.png);
}
