'use strict';

// scripts/worker-context-measure.mjs produces card 2395's done measurement (mean context per request and send-backs
// for the three main workers). These tests pin the CLI entry under every way it gets invoked and the numbers it reports.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const REPO = path.resolve(__dirname, '..');
const SCRIPT_REL = path.join('scripts', 'worker-context-measure.mjs');
const SCRIPT = path.join(REPO, SCRIPT_REL);
const load = () => import(pathToFileURL(SCRIPT).href);

const T0 = Date.parse('2026-12-01T00:00:00Z');
const MINUTE = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const usage = (input, read = 0, created = 0) => ({ input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: created });
const asst = (ms, requestId, u, content = [{ type: 'text', text: 'x' }], extra = {}) =>
  ({ type: 'assistant', timestamp: iso(ms), requestId, message: { id: 'msg_' + requestId, usage: u, content }, ...extra });
const toolResult = (ms, id, content, extra = {}) =>
  ({ type: 'user', timestamp: iso(ms), message: { content: [{ type: 'tool_result', tool_use_id: id, content }] }, ...extra });

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTree(dir));
  return dir;
}

test('measureRecords counts a request once when its records repeat, in one session or across sessions', async () => {
  const { measureRecords } = await load();
  const a = [asst(T0 + 1, 'r1', usage(10, 100, 5)), asst(T0 + 2, 'r1', usage(10, 100, 5)), asst(T0 + 3, 'r2', usage(20, 200))];
  const resumed = [asst(T0 + 1, 'r1', usage(10, 100, 5))];
  const r = measureRecords([a, resumed], T0, T0 + MINUTE);
  assert.equal(r.requests, 2);
  assert.equal(r.sessions, 1, 'a session whose only request is a repeat is not a new session');
  assert.equal(r.meanContextPerRequest, Math.round((115 + 220) / 2));
});

test('measureRecords keys a record without requestId by its message id', async () => {
  const { measureRecords } = await load();
  const rec = (ms) => ({ type: 'assistant', timestamp: iso(ms), message: { id: 'msg_same', usage: usage(7), content: [] } });
  const r = measureRecords([[rec(T0 + 1), rec(T0 + 2)]], T0, T0 + MINUTE);
  assert.equal(r.requests, 1);
  assert.equal(r.meanContextPerRequest, 7);
});

test('measureRecords leaves out sidechain (subagent) requests and tool results', async () => {
  const { measureRecords } = await load();
  const records = [
    asst(T0 + 1, 'main', usage(100), [{ type: 'tool_use', id: 'toolu_1', name: 'REPL' }]),
    asst(T0 + 2, 'side', usage(900_000), [{ type: 'tool_use', id: 'toolu_2', name: 'Read' }], { isSidechain: true }),
    toolResult(T0 + 3, 'toolu_2', 'y'.repeat(5000), { isSidechain: true })
  ];
  const r = measureRecords([records], T0, T0 + MINUTE);
  assert.equal(r.requests, 1);
  assert.equal(r.meanContextPerRequest, 100);
  assert.equal(r.toolChars.Read, undefined);
});

test('measureRecords window is [start, end): start counts, end and earlier records do not', async () => {
  const { measureRecords } = await load();
  const start = T0; const end = T0 + MINUTE;
  const records = [asst(start - 1, 'before', usage(1)), asst(start, 'first', usage(10)), asst(end - 1, 'last', usage(20)), asst(end, 'after', usage(1000))];
  const r = measureRecords([records], start, end);
  assert.equal(r.requests, 2);
  assert.equal(r.meanContextPerRequest, 15);
});

test('measureRecords attributes tool output to the calling tool, even when the call was made before the window', async () => {
  const { measureRecords } = await load();
  const records = [
    asst(T0 - 5, 'call', usage(1), [{ type: 'tool_use', id: 'toolu_r', name: 'REPL' }, { type: 'tool_use', id: 'toolu_b', name: 'Bash' }]),
    toolResult(T0 + 1, 'toolu_r', 'a'.repeat(300)),
    toolResult(T0 + 2, 'toolu_b', [{ type: 'text', text: 'b'.repeat(40) }, { type: 'image', source: {} }, { type: 'text', text: 'c'.repeat(2) }]),
    toolResult(T0 + 3, 'toolu_gone', 'd'.repeat(9)),
    { type: 'attachment', timestamp: iso(T0 + 4), attachment: { type: 'poll_events', envelopes: ['e'.repeat(50), 'f'.repeat(25)] } },
    toolResult(T0 + MINUTE, 'toolu_r', 'late'.repeat(100))
  ];
  const r = measureRecords([records], T0, T0 + MINUTE);
  assert.deepEqual(r.toolChars, { REPL: 300, Bash: 42, unknown: 9, poll_events: 75 });
  assert.deepEqual(r.toolCalls, { REPL: 1, Bash: 1, unknown: 1, poll_events: 1 });
  assert.equal(r.images, 1);
  assert.equal(r.requests, 0, 'the request that made the calls is outside the window');
});

test('measureRecords splits long sessions (101+ requests) from short ones', async () => {
  const { measureRecords, LONG_SESSION_REQUESTS } = await load();
  assert.equal(LONG_SESSION_REQUESTS, 101);
  const long = Array.from({ length: LONG_SESSION_REQUESTS }, (_, i) => asst(T0 + i, 'L' + i, usage(10)));
  const short = [asst(T0 + 1, 'S0', usage(10))];
  const r = measureRecords([long, short], T0, T0 + MINUTE);
  assert.equal(r.sessions, 2);
  assert.equal(r.longSessionShare, 0.5);
  assert.equal(r.longSessionContextShare, 101 / 102);
});

const { HiveManager } = loadTs('src/main/hive.ts');

async function reworkFloor(t) {
  const home = tmp(t, 'md-measure-sendbacks-');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', assignment: 'pool', status: 'blocked', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-05T00:00:00Z' }]);
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'god-1', 'outbox', 'm0.json'),
    JSON.stringify({ to: 'w1', act: 'request', subject: 'rework', body: 'again', rework: 'c', escalate: false }), 'utf8');
  await hive.routeOnce();
  await hive.flushWrites();
  return path.join(home, 'hive', 'log.jsonl');
}

test('countSendBacks counts the rework record Camp writes to log.jsonl for a send-back', async (t) => {
  const { countSendBacks } = await load();
  const before = Date.now() - MINUTE;
  const logPath = await reworkFloor(t);
  const counts = countSendBacks(logPath, ['w1', 'w2'], before, Date.now() + MINUTE);
  assert.deepEqual(counts, { w1: 1, w2: 0 });
  assert.deepEqual(countSendBacks(logPath, ['w1'], before - 10 * MINUTE, before), { w1: 0 }, 'outside the window');
});

test('countSendBacks reads a live log.jsonl rework line and skips look-alikes', async (t) => {
  const { countSendBacks } = await load();
  const dir = tmp(t, 'md-measure-log-');
  const logPath = path.join(dir, 'log.jsonl');
  const ts = T0 + MINUTE;
  const lines = [
    // verbatim shape of a live record (2026-12-08), ts moved into the window
    '{"ts":' + ts + ',"kind":"rework","from":"harness","id":"task-20261208092826-2395","assignee":"w1","reopened":false,"escalate":false}',
    JSON.stringify({ ts, kind: 'rework-ignored', from: 'god-1', id: 'c', assignee: 'w1' }),
    JSON.stringify({ ts, kind: 'message', from: 'god-1', to: 'w1', subject: 'rework this', rework: 'c' }),
    JSON.stringify({ ts, kind: 'rework', from: 'god-1', id: 'd', assignee: 'someone-else' }),
    JSON.stringify({ ts: ts + MINUTE, kind: 'rework', from: 'god-1', id: 'e', assignee: 'w1' }),
    '{"ts":' + ts + ',"kind":"rework","assignee":"w1"'
  ];
  fs.writeFileSync(logPath, lines.join('\n') + '\n');
  assert.deepEqual(countSendBacks(logPath, ['w1'], T0, T0 + 2 * MINUTE), { w1: 1 });
  assert.deepEqual(countSendBacks(path.join(dir, 'missing.jsonl'), ['w1'], T0, T0 + 2 * MINUTE), { w1: 0 });
});

// CLI: a fixture projects folder and log for agent w1, measured in [T0, T0 + 1 min).
function cliFixture(t) {
  const dir = tmp(t, 'md-measure-cli-');
  const projects = path.join(dir, 'projects');
  const session = path.join(projects, '-home-u--hive-scratch-w1-repo');
  fs.mkdirSync(session, { recursive: true });
  const records = [asst(T0 + 1, 'r1', usage(10, 100)), asst(T0 + 2, 'r1', usage(10, 100)), asst(T0 + 3, 'r2', usage(30, 300))];
  fs.writeFileSync(path.join(session, 's1.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const log = path.join(dir, 'log.jsonl');
  fs.writeFileSync(log, JSON.stringify({ ts: T0 + 5, kind: 'rework', from: 'god-1', id: 'c', assignee: 'w1' }) + '\n');
  const out = path.join(dir, 'out.json');
  const args = ['--end', iso(T0 + MINUTE), '--days', String(MINUTE / 86_400_000), '--agents', 'w1', '--projects', projects, '--log', log, '--json', out];
  return { dir, args, out };
}

function runCli(t, scriptArg, cwd) {
  const f = cliFixture(t);
  const r = spawnSync(process.execPath, [scriptArg, ...f.args], { cwd, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(r.stdout.trim(), '', 'the script printed nothing: its entry guard did not run main');
  const printed = JSON.parse(r.stdout);
  assert.equal(printed.agents.w1.requests, 2);
  assert.equal(printed.agents.w1.meanContextPerRequest, Math.round((110 + 330) / 2));
  assert.deepEqual(printed.sendBacks, { w1: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.out, 'utf8')), printed, '--json writes the printed result');
  return f;
}

test('CLI runs when invoked by a relative path from the repo root', (t) => {
  runCli(t, SCRIPT_REL, REPO);
});

test('CLI runs when invoked through a symlink in a folder whose name has a space', (t) => {
  const dir = tmp(t, 'md measure link ');
  const link = path.join(dir, 'measure.mjs');
  fs.symlinkSync(SCRIPT, link);
  runCli(t, link, dir);
});

test('CLI runs from a path that has spaces and URL-escaped characters', (t) => {
  const dir = tmp(t, 'md measure #copy% ');
  const copy = path.join(dir, 'worker context measure.mjs');
  fs.copyFileSync(SCRIPT, copy);
  runCli(t, copy, os.tmpdir());
});

test('measureRecords reports the tool-result share of cache reads', async () => {
  const { measureRecords } = await load();
  // 400 chars = 100 tokens, read by the two later requests (cache reads 1000 and 1000).
  const recs = [
    asst(T0 + 1, 'r1', usage(10, 0, 5), [{ type: 'tool_use', id: 't1', name: 'Bash' }]),
    toolResult(T0 + 2, 't1', 'x'.repeat(400)),
    asst(T0 + 3, 'r2', usage(10, 1000)),
    asst(T0 + 4, 'r3', usage(10, 1000))
  ];
  const r = measureRecords([recs], T0, T0 + MINUTE);
  assert.equal(r.cacheReadTokens, 2000);
  assert.equal(r.toolResultCacheReadTokens, 200);
  assert.equal(r.toolResultCacheReadShare, 0.1);
});

test('endTurnStats measures the closing text of each turn, skipping sidechains and tool-call endings', async () => {
  const { endTurnStats } = await load();
  const user = (ms, text) => ({ type: 'user', timestamp: iso(ms), message: { content: text } });
  const recs = [
    user(T0, 'go'),
    asst(T0 + MINUTE, 'a', usage(1), [{ type: 'text', text: 'abcde' }]),
    toolResult(T0 + 2 * MINUTE, 't1', 'r'),
    asst(T0 + 3 * MINUTE, 'b', usage(1), [{ type: 'text', text: '1234567890' }]),
    asst(T0 + 3 * MINUTE, 'c', usage(1), [{ type: 'text', text: 'side'.repeat(50) }], { isSidechain: true }),
    user(T0 + 4 * MINUTE, 'next'),
    asst(T0 + 5 * MINUTE, 'd', usage(1), [{ type: 'tool_use', id: 't2', name: 'Bash', input: {} }]),
  ];
  const r = endTurnStats([recs], T0, T0 + 60 * MINUTE);
  assert.equal(r.turns, 1);
  assert.equal(r.noTextTurns, 1);
  assert.equal(r.meanChars, 10);
});
