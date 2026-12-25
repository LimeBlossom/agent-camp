/**
 * `<hive>/bin/runtime/hive-card <id>... [--full]`: one card's working fields instead of the
 * whole JSON a jq select returns (card task-20261208092826-2395). Long briefs and notes keep
 * their newest part; difficultyHistory, claims, merge reviews and older Q&A are left out and
 * named in a footer. `--full` prints the whole card as JSON. Exit 0 when every id is found,
 * 1 when one is unknown (stderr names it), 2 on misuse.
 */
export const HIVE_CARD_CJS = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const BRIEF_TAIL = 2000;
const NOTES_TAIL = 1500;
const RESULT_MAX = 1500;
const ASK_MAX = 600;
const SHOWN = new Set(['id', 'title', 'status', 'assignee', 'project', 'priority', 'difficulty', 'kind', 'steps', 'stepsDone', 'currentStep',
  'dependsOn', 'related', 'needs', 'netAllow', 'attachments', 'description', 'brief', 'result', 'notes', 'humanQA', 'testsReady', 'sendBacks',
  'createdAt', 'updatedAt', 'unityBroker']);
const args = process.argv.slice(2);
const full = args.includes('--full');
const ids = args.filter((a) => a !== '--full');
if (!ids.length) { process.stderr.write('usage: hive-card <id>... [--full]\\n'); process.exit(2); }
const root = process.env.HIVE_ROOT || path.join(__dirname, '..');
let tasks;
try { tasks = JSON.parse(fs.readFileSync(path.join(root, 'tasks.json'), 'utf8')).tasks || []; }
catch (e) { process.stderr.write('hive-card: cannot read ' + path.join(root, 'tasks.json') + ': ' + e.message + '\\n'); process.exit(2); }
const list = (v) => Array.isArray(v) ? v.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join(', ') : String(v);
const tail = (s, n) => s.length > n ? '[' + (s.length - n) + ' older chars left out]\\n...' + s.slice(-n) : s;
const head = (s, n) => s.length > n ? s.slice(0, n) + '... [' + (s.length - n) + ' more chars]' : s;
/** A card parked on a Unity run (unityBroker) shows the park only while the broker still holds a request for it. */
function unityRequestLive(t) {
  // A card released to the pool has no assignee; its request is still filed under the worker that released it.
  const agentDir = path.join(root, 'agents', String(t.assignee || t.releasedBy || ''));
  for (const d of ['unity-requests', 'job-requests']) {
    for (const dir of [path.join(agentDir, d), path.join(agentDir, d, '.running')]) {
      let files = [];
      try { files = fs.readdirSync(dir); } catch (e) { continue; }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        try { const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); if (r && r.cardId === t.id) return true; } catch (e) { /* torn file */ }
      }
    }
  }
  return false;
}
function clockCst(park) {
  const at = park && typeof park.at === 'string' ? new Date(park.at) : null;
  if (!at || isNaN(at.getTime())) return 'an unknown time';
  // The zone is named for the date itself (CST or CDT), not fixed to CST.
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' }).formatToParts(at);
  const got = (type) => (parts.find((p) => p.type === type) || {}).value || '';
  return got('hour') + ':' + got('minute') + ' ' + got('timeZoneName');
}
function compact(t) {
  const out = [];
  out.push('# ' + t.id + ' [' + (t.status || '?') + '] ' + (t.title || ''));
  if (t.unityBroker && unityRequestLive(t)) out.push('parked on a Unity run since ' + clockCst(t.unityBroker));
  out.push(['assignee', 'project', 'priority', 'difficulty', 'kind', 'sendBacks', 'createdAt', 'updatedAt']
    .filter((k) => t[k] !== undefined && t[k] !== null && t[k] !== '').map((k) => k + ' ' + t[k]).join('; '));
  if (Array.isArray(t.steps) && t.steps.length) {
    out.push('steps: ' + t.steps.map((s, i) => (i + 1) + ' ' + (s && s.kind ? s.kind + ': ' : '') + (s && (s.title || s.text) || '')).join(' | ')
      + (t.stepsDone !== undefined ? ' (done: ' + list(t.stepsDone) + ')' : ''));
  }
  for (const k of ['dependsOn', 'related', 'needs', 'netAllow']) if (Array.isArray(t[k]) && t[k].length) out.push(k + ': ' + list(t[k]));
  if (Array.isArray(t.attachments) && t.attachments.length) out.push('attachments: ' + t.attachments.map((a) => a && a.path ? (a.kind ? a.kind + ' ' : '') + a.path : JSON.stringify(a)).join(', '));
  if (t.testsReady && typeof t.testsReady === 'object') {
    const r = t.testsReady;
    out.push('testsReady: branch ' + r.branch + ' head ' + r.head + (r.worktree ? ' worktree ' + r.worktree : '') + (r.uncovered ? ' uncovered ' + JSON.stringify(r.uncovered) : ''));
  }
  if (typeof t.description === 'string' && t.description) out.push('\\n## description\\n' + t.description);
  if (typeof t.brief === 'string' && t.brief) out.push('\\n## brief\\n' + tail(t.brief, BRIEF_TAIL));
  if (t.result !== undefined && t.result !== null && t.result !== '') out.push('\\n## result\\n' + head(typeof t.result === 'string' ? t.result : JSON.stringify(t.result), RESULT_MAX));
  if (typeof t.notes === 'string' && t.notes) out.push('\\n## notes\\n' + tail(t.notes, NOTES_TAIL));
  const asks = Array.isArray(t.humanQA) ? t.humanQA : [];
  if (asks.length) {
    const last = asks[asks.length - 1] || {};
    out.push('\\n## last ask (' + asks.length + ' in all)\\nq: ' + head(String(last.q || ''), ASK_MAX) + '\\na: ' + (last.a ? head(String(last.a), ASK_MAX) : '(open)'));
  }
  const omitted = Object.keys(t).filter((k) => !SHOWN.has(k));
  out.push('\\n(' + (omitted.length ? 'left out: ' + omitted.join(', ') + '. ' : '') + 'The whole card: hive-card ' + t.id + ' --full)');
  return out.filter((l) => l !== '').join('\\n');
}
// Card 5368: done cards older than a day live in tasks-archive.jsonl, one per line. Read only on a miss; the last
// line per id wins, and an unparseable line (a torn tail) is skipped. A live card always wins.
let archived = null;
function fromArchive(id) {
  if (archived === null) {
    archived = new Map();
    let text = '';
    try { text = fs.readFileSync(path.join(root, 'tasks-archive.jsonl'), 'utf8'); } catch (e) { /* no archive yet */ }
    for (const line of text.split('\\n')) {
      if (!line) continue;
      try { const c = JSON.parse(line); if (c && typeof c.id === 'string') archived.set(c.id, c); } catch (e) { /* torn line */ }
    }
  }
  return archived.get(id);
}
const found = [];
let missing = false;
for (const id of ids) {
  const t = tasks.find((x) => x && x.id === id) || fromArchive(id);
  if (t) found.push(t);
  else { process.stderr.write('hive-card: no card ' + id + ' in tasks.json or tasks-archive.jsonl\\n'); missing = true; }
}
if (full) { if (found.length) process.stdout.write(JSON.stringify(found.length === 1 && ids.length === 1 ? found[0] : found, null, 2) + '\\n'); }
else process.stdout.write(found.map(compact).join('\\n\\n---\\n\\n') + (found.length ? '\\n' : ''));
process.exit(missing ? 1 : 0);
`;
