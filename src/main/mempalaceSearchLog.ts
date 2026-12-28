/**
 * `<hive>/bin/search-log/mempalace`: a PATH shim that runs the real `mempalace` unchanged and,
 * for `search`, appends one row to `<agentDir>/memory-search-log.jsonl`:
 * `{id, ts, agent, card, engine, model, query, queryLen, hits, results, exitCode}`. `results` holds
 * `{wing, room, source, paths, score}` per hit; `paths` are the hive-relative notes the hit can be
 * (the CLI prints only a file name; when a wing uses that name twice, the notes holding the hit's
 * longest text line are kept, or all of them when none does). mempalaceUse.ts
 * appends whether a hit was opened, and `<hive>/bin/mempalace-report` totals the rows.
 * The file is per agent because the agent jail writes only its own folder.
 * Logging is best effort: a failed append never changes what the search prints or its exit code.
 */
export const MEMPALACE_SEARCH_LOG_CJS = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { spawn } = require('node:child_process');
const RECURSION_ENV = 'HIVE_MEMPALACE_SHIM';
if (process.env[RECURSION_ENV]) { process.stderr.write('mempalace: the hive logging shim ran itself instead of the real mempalace\\n'); process.exit(127); }
const me = fs.realpathSync(process.argv[1]);
const mine = [me, path.resolve(process.argv[1])];
const HEAD_BYTES = 4096;
// The shim on PATH is a wrapper that execs this file, so it is skipped by content, not by name.
const wrapsMe = (p) => {
  try {
    const fd = fs.openSync(p, 'r'); const b = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, b, 0, HEAD_BYTES, 0); fs.closeSync(fd);
    const head = b.subarray(0, n).toString('utf8');
    return mine.some((m) => head.includes(m));
  } catch { return false; }
};
const real = (process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, 'mempalace'))
  .find((p) => { try { return fs.statSync(p).isFile() && fs.realpathSync(p) !== me && !wrapsMe(p); } catch { return false; } });
if (!real) { process.stderr.write('mempalace: not installed (no mempalace on PATH besides the hive logging shim)\\n'); process.exit(127); }
const args = process.argv.slice(2);
const FLAGS_WITH_VALUE = new Set(['--palace', '--backend', '--wing', '--room', '--results', '--query-task', '--since', '--before']);
let sub = null, query = null;
for (let i = 0; i < args.length; i++) {
  if (FLAGS_WITH_VALUE.has(args[i])) { i++; continue; }
  if (args[i].startsWith('-')) continue;
  if (sub === null) sub = args[i]; else if (query === null) query = args[i];
}
const isSearch = sub === 'search';
const child = spawn(real, args, { env: { ...process.env, [RECURSION_ENV]: '1' }, stdio: ['inherit', isSearch ? 'pipe' : 'inherit', 'inherit'] });
const results = [];
// Per hit, beside the row: whether its Match line has passed, and the longest line of its text since.
const texts = [];
const decoder = new StringDecoder('utf8');
let tail = '';
function readLine(l) {
  // A hit's header is indented 2, its text 6, so a quoted header line in the text starts no hit.
  const head = /^ {2}\\[(\\d+)\\]\\s+(.*)$/.exec(l);
  // Hits are numbered in order, so a quoted "[1]" inside a hit's text is not a new hit.
  if (head && Number(head[1]) === results.length + 1) {
    const cut = head[2].indexOf(' / ');
    texts.push({ past: false, longest: '' });
    results.push({ wing: (cut < 0 ? head[2] : head[2].slice(0, cut)).trim(), room: cut < 0 ? null : head[2].slice(cut + 3).trim(), source: null, paths: [], score: null });
    return;
  }
  const hit = results[results.length - 1];
  if (!hit) return;
  const text = texts[texts.length - 1];
  if (text.past) {
    const line = l.startsWith('      ') ? l.slice(6).trimEnd() : '';
    if (line.length > text.longest.length) text.longest = line;
    return;
  }
  const source = hit.source === null ? /^\\s+Source:\\s*(.+?)\\s*$/.exec(l) : null;
  if (source) { hit.source = source[1]; return; }
  if (!/^\\s+Match:/.test(l)) return;
  text.past = true;
  const score = /^\\s+Match:\\s*(?:[a-z0-9_]+=)?(-?\\d+(?:\\.\\d+)?)/i.exec(l);
  if (score) hit.score = Number(score[1]);
}
if (isSearch) child.stdout.on('data', (b) => {
  process.stdout.write(b);
  const lines = (tail + decoder.write(b)).split('\\n');
  tail = lines.pop();
  for (const l of lines) readLine(l);
});
const root = process.env.HIVE_ROOT || path.join(__dirname, '..');
const readJson = (name) => { try { return JSON.parse(fs.readFileSync(path.join(root, name), 'utf8')); } catch { return null; } };
function cardOf(agent) {
  const file = readJson('tasks.json');
  const tasks = file && Array.isArray(file.tasks) ? file.tasks : [];
  const ids = tasks.filter((t) => t && t.assignee === agent && t.status === 'doing' && !t.handedOff && !t.workerWait).map((t) => t.id);
  return ids.length ? ids.join(', ') : null;
}
function engineOf(agent) {
  const fleet = readJson('fleet.json');
  const live = fleet && Array.isArray(fleet.agents) ? fleet.agents.find((a) => a && a.id === agent) : null;
  if (live && live.engine) return { engine: live.engine, model: live.model || null };
  const reg = readJson('registry.json');
  const known = reg && reg.agents ? reg.agents[agent] : null;
  return { engine: known ? known.provider || 'claude' : null, model: null };
}
// The palace is mined from palace-stage/<agent>/, a copy of agents/<agent>/ (palaceInputs.ts).
const NOTE_DIRS = ['research', 'reviews'];
const plain = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_');
function findNamed(abs, rel, name, out) {
  let entries = [];
  try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.isDirectory() && !e.name.startsWith('.')) findNamed(path.join(abs, e.name), rel + '/' + e.name, name, out);
    else if (e.isFile() && e.name === name) out.push(rel + '/' + e.name);
  }
}
function holds(rel, line) {
  try { return fs.readFileSync(path.join(root, rel), 'utf8').includes(line); } catch { return false; }
}
function notePaths(wing, source, line) {
  const agents = path.join(root, 'agents');
  let names = [];
  try { names = fs.readdirSync(agents); } catch { return []; }
  const id = names.includes(wing) ? wing : names.find((n) => plain(n) === plain(wing));
  if (!id || !source) return [];
  const staged = source.split('palace-stage/')[1];
  if (staged) return ['agents/' + id + '/' + staged.split('/').slice(1).join('/')];
  const name = path.basename(source);
  const out = [];
  if (fs.existsSync(path.join(agents, id, name))) out.push('agents/' + id + '/' + name);
  for (const d of NOTE_DIRS) findNamed(path.join(agents, id, d), 'agents/' + id + '/' + d, name, out);
  if (out.length < 2 || !line) return out;
  const holding = out.filter((rel) => holds(rel, line));
  return holding.length ? holding : out;
}
child.on('error', (e) => { process.stderr.write('mempalace: ' + e.message + '\\n'); process.exit(127); });
child.on('close', (code, signal) => {
  const dir = process.env.AGENT_DIR;
  if (isSearch && dir) {
    try {
      readLine(tail + decoder.end());
      const agent = process.env.AGENT_ID || path.basename(dir);
      results.forEach((r, i) => { r.paths = notePaths(r.wing, r.source, texts[i].longest); });
      const row = { id: randomUUID(), ts: new Date().toISOString(), agent, card: cardOf(agent), ...engineOf(agent), query: query || '', queryLen: (query || '').length, hits: results.length, results, exitCode: code === null ? signal : code };
      const log = path.join(dir, 'memory-search-log.jsonl');
      const st = fs.lstatSync(log, { throwIfNoEntry: false });
      // A pipe in place of the log would hold this search open.
      if (!st || st.isFile()) fs.appendFileSync(log, JSON.stringify(row) + '\\n');
    } catch { /* best effort */ }
  }
  process.exit(code === null ? 1 : code);
});
`;
