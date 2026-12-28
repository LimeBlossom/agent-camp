/**
 * `<hive>/bin/mempalace-report [--days N] [--cap-mb N] [--json]`: totals every agent's
 * memory-search-log.jsonl (rows: mempalaceSearchLog.ts and mempalaceUse.ts) for the last N days.
 * The use rate covers only searches tied to a session (mempalaceUse.ts can see no opening for the
 * others) that returned a note whose opening can be seen: rows from before hits were logged, and hits
 * on the searcher's own memory.md, are left out of it. Exit 2 on misuse.
 */
export const MEMPALACE_REPORT_CJS = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const DAY_MS = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;
const TOP_QUERIES = 10;
const TOP_SOURCES = 20;
const opts = { days: 14, capMb: 200, json: false };
const usage = (why) => { process.stderr.write('mempalace-report: ' + why + '\\nusage: mempalace-report [--days N] [--cap-mb N] [--json]\\n'); process.exit(2); };
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--json') { opts.json = true; continue; }
  const key = args[i] === '--days' ? 'days' : args[i] === '--cap-mb' ? 'capMb' : null;
  if (!key) usage('unknown option ' + args[i]);
  const n = Number(args[++i]);
  if (!(n > 0) || !Number.isFinite(n)) usage(args[i - 1] + ' needs a number above 0');
  opts[key] = n;
}
const root = process.env.HIVE_ROOT || path.join(__dirname, '..');
const agentsDir = path.join(root, 'agents');
let ids = [];
try { ids = fs.readdirSync(agentsDir); } catch (e) { process.stderr.write('mempalace-report: cannot read ' + agentsDir + ': ' + e.message + '\\n'); process.exit(2); }
const since = Date.now() - opts.days * DAY_MS;
const inWindow = (r) => Date.parse(r.ts) >= since;
const searches = [], greps = [], usedPaths = new Map(), tied = new Set();
for (const id of ids) {
  let text = '';
  const file = path.join(agentsDir, id, 'memory-search-log.jsonl');
  // The agent owns this folder: reading a pipe put there would never end.
  try { if (!fs.lstatSync(file).isFile()) continue; text = fs.readFileSync(file, 'utf8'); } catch { continue; }
  for (const line of text.split('\\n')) {
    if (!line) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object') continue;
    if (r.kind === 'session') tied.add(r.search);
    else if (r.kind === 'use') { if (!usedPaths.has(r.search)) usedPaths.set(r.search, new Set()); usedPaths.get(r.search).add(r.path); }
    else if (r.kind === 'grep') { if (inWindow(r)) greps.push(r); }
    else if (r.kind === undefined && inWindow(r)) searches.push({ ...r, agent: r.agent || id });
  }
}
const count = (map, key) => map.set(key, (map.get(key) || 0) + 1);
const ranked = (map) => [...map].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
const localDay = (ts) => { const d = new Date(ts); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const watched = (r) => (Array.isArray(r.results) ? r.results : []).flatMap((h) => (h && Array.isArray(h.paths) ? h.paths : [])).filter((p) => p !== 'agents/' + r.agent + '/memory.md');
const perDay = new Map(), queries = new Map(), returned = new Map(), models = new Map();
const everUsed = new Set();
let judged = 0, used = 0;
for (const r of searches) {
  count(perDay, localDay(r.ts) + '  ' + r.agent);
  if (typeof r.query === 'string' && r.query.trim()) count(queries, r.query.trim().replace(/\\s+/g, ' ').toLowerCase());
  const paths = [...new Set(watched(r))];
  if (!tied.has(r.id) || !paths.length) continue;
  const opened = usedPaths.get(r.id);
  judged++;
  if (opened) used++;
  const model = r.model || r.engine || 'unknown';
  const m = models.get(model) || { judged: 0, used: 0 };
  m.judged++; if (opened) m.used++;
  models.set(model, m);
  for (const p of paths) { count(returned, p); if (opened && opened.has(p)) everUsed.add(p); }
}
const neverUsed = ranked(returned).filter(([p]) => !everUsed.has(p));
function bytesUnder(dir) {
  let total = 0, entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += bytesUnder(p);
    else if (e.isFile()) { try { total += fs.statSync(p).size; } catch { /* removed mid-walk */ } }
  }
  return total;
}
const palaceBytes = bytesUnder(path.join(root, '..', 'palace'));
const report = {
  days: opts.days, searches: searches.length, judged, used, useRate: judged ? used / judged : null,
  perAgentDay: ranked(perDay).map(([k, n]) => ({ day: k.slice(0, 10), agent: k.slice(12), searches: n })).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)),
  byModel: [...models].map(([model, m]) => ({ model, ...m })),
  topQueries: ranked(queries).slice(0, TOP_QUERIES).map(([query, n]) => ({ query, searches: n })),
  neverUsedCount: neverUsed.length,
  neverUsed: neverUsed.slice(0, TOP_SOURCES).map(([source, n]) => ({ source, returned: n })),
  grepsWithoutSearch: greps.length,
  palaceBytes, capBytes: opts.capMb * MB
};
if (opts.json) { process.stdout.write(JSON.stringify(report, null, 2) + '\\n'); process.exit(0); }
const pct = (a, b) => Math.round(100 * a / b) + '%';
const out = [];
const section = (title, rows) => { out.push('', title); for (const r of rows.length ? rows : ['(none)']) out.push('  ' + r); };
out.push('Mempalace searches, last ' + opts.days + ' days: ' + searches.length);
out.push('Hit-use rate: ' + (judged ? pct(used, judged) + ' (' + used + ' of ' + judged + ' searches had a returned note opened later in the session)' : 'no search can be judged yet'));
if (searches.length > judged) out.push('Not judged: ' + (searches.length - judged) + ' (no session recorded, no hit detail, or no hit whose opening can be seen)');
out.push('Sessions that grepped mined notes without searching first: ' + greps.length);
out.push('Palace size: ' + (palaceBytes / MB).toFixed(1) + ' MB of the ' + opts.capMb + ' MB cap (' + pct(palaceBytes, report.capBytes) + ')' + (palaceBytes > report.capBytes ? ', OVER' : ''));
section('Searches per agent and day', report.perAgentDay.map((r) => r.day + '  ' + r.agent + '  ' + r.searches));
section('Hit use by model', report.byModel.map((r) => r.model + '  ' + r.used + ' of ' + r.judged));
section('Top queries', report.topQueries.map((r) => r.searches + '  ' + r.query));
section('Returned but never opened (' + neverUsed.length + ')', report.neverUsed.map((r) => r.returned + '  ' + r.source));
process.stdout.write(out.join('\\n') + '\\n');
`;
