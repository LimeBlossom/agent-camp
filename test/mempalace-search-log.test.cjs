'use strict';

/**
 * Card task-20261208043441-2338: every agent `mempalace search` leaves one row
 * (the query, card, engine and hits) in <agentDir>/memory-search-log.jsonl so a later
 * review can total real usage. Other subcommands leave none; output and exit code pass through.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { MEMPALACE_SEARCH_LOG_CJS } = loadTs('src/main/mempalaceSearchLog.ts');
const { withHiveSearchLog } = loadTs('src/main/pty.ts');
const POSIX = process.platform !== 'win32';
const RUN_TIMEOUT_MS = 10000;

function rig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-searchlog-'));
  t.after(() => rmTree(home));
  const realDir = path.join(home, 'real'), shimDir = path.join(home, 'bin', 'search-log'), agent = path.join(home, 'agent');
  for (const d of [realDir, shimDir, agent]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(realDir, 'mempalace'), '#!/bin/sh\ncase " $* " in *" search "*) printf "  [1] a / general\\n      Source: x.md\\n  [2] b / general\\n"; exit 0;; esac\necho other "$@"; exit 3\n');
  fs.chmodSync(path.join(realDir, 'mempalace'), 0o755);
  const cjs = path.join(home, 'bin', 'shim.cjs');
  fs.writeFileSync(cjs, MEMPALACE_SEARCH_LOG_CJS);
  fs.writeFileSync(path.join(shimDir, 'mempalace'), `#!/bin/sh\nexec "${process.execPath}" "${cjs}" "$@"\n`);
  fs.chmodSync(path.join(shimDir, 'mempalace'), 0o755);
  const runWith = (pathVar, ...args) => spawnSync(path.join(shimDir, 'mempalace'), args, {
    encoding: 'utf8', timeout: RUN_TIMEOUT_MS, env: { PATH: pathVar, AGENT_DIR: agent, AGENT_ID: 'a1' }
  });
  const run = (...args) => runWith(`${shimDir}${path.delimiter}${realDir}:/usr/bin:/bin`, ...args);
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true }); fs.writeFileSync(path.join(home, rel), text); };
  /** Makes the real mempalace print these lines, whatever it is asked. */
  const prints = (...lines) => {
    put('real/out.txt', lines.join('\n') + '\n');
    put('real/mempalace', `#!/bin/sh\ncat "${path.join(home, 'real', 'out.txt')}"\n`);
    fs.chmodSync(path.join(realDir, 'mempalace'), 0o755);
  };
  const rows = () => fs.readFileSync(path.join(agent, 'memory-search-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { agent, run, runWith, shimDir, home, put, prints, rows };
}

test('a wrapped search writes one row and passes output through', { skip: !POSIX }, (t) => {
  const { agent, run } = rig(t);
  const r = run('--palace', '/p', 'search', 'hello world', '--results', '5');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Source: x\.md/);
  const rows = fs.readFileSync(path.join(agent, 'memory-search-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 1);
  const none = { paths: [], score: null };
  assert.deepEqual({ ...rows[0], ts: 'x', id: 'i' }, {
    id: 'i', ts: 'x', agent: 'a1', card: null, engine: null, model: null, query: 'hello world', queryLen: 11, hits: 2,
    results: [{ wing: 'a', room: 'general', source: 'x.md', ...none }, { wing: 'b', room: 'general', source: null, ...none }], exitCode: 0
  });
  assert.match(rows[0].id, /^[0-9a-f-]{36}$/);
  assert.ok(!Number.isNaN(Date.parse(rows[0].ts)));
});

test("a search row carries the query, the card, the engine and each hit's note, wing, room and score", { skip: !POSIX }, (t) => {
  const { run, put, prints, rows } = rig(t);
  put('agents/worker-b/memory-archive.md', 'x');
  put('agents/worker-b/research/shaders/fog.md', 'x');
  put('agents/worker-b/reviews/fog.md', 'x');
  put('tasks.json', JSON.stringify({ tasks: [
    { id: 'c-other', status: 'doing', assignee: 'a2' }, { id: 'c-done', status: 'done', assignee: 'a1' },
    { id: 'c-parked', status: 'doing', assignee: 'a1', workerWait: { at: 'x' } }, { id: 'c-1', status: 'doing', assignee: 'a1' }
  ] }));
  put('fleet.json', JSON.stringify({ agents: [{ id: 'a1', engine: 'codex', model: 'm-1' }] }));
  prints(
    '  Results for: "fog"', '',
    '  [1] worker-b / decisions', '      Source: memory-archive.md', '      Match:  0.612', '', '      see list:', '      [1] not a hit', '',
    '  [2] worker_b / general', '      Source: fog.md', '      Match:  cosine=0.41  bm25=2.5', '', '      Source: quoted in the text', ''
  );
  const r = run('search', '--wing', 'worker-b', '--results', '2', 'fog');
  assert.equal(r.status, 0, r.stderr);
  const [row] = rows();
  assert.deepEqual([row.query, row.card, row.engine, row.model, row.hits], ['fog', 'c-1', 'codex', 'm-1', 2]);
  assert.deepEqual(row.results, [
    { wing: 'worker-b', room: 'decisions', source: 'memory-archive.md', paths: ['agents/worker-b/memory-archive.md'], score: 0.612 },
    { wing: 'worker_b', room: 'general', source: 'fog.md', paths: ['agents/worker-b/research/shaders/fog.md', 'agents/worker-b/reviews/fog.md'], score: 0.41 }
  ]);
});

/** Two notes of one wing share the name fog.md; the CLI prints only that name. */
function twoFogNotes(t, textLines) {
  const r = rig(t);
  r.put('agents/worker-b/research/shaders/fog.md', '# Fog\nUse depth.\nThe fog shader samples depth before the blur pass.\n');
  r.put('agents/worker-b/reviews/fog.md', '# Fog review\nUse depth.\n');
  r.prints('  [1] worker-b / general', '      Source: fog.md', '      Match:  cosine=0.5', '', ...textLines.map((l) => '      ' + l), '', '  ────');
  const out = r.run('search', 'fog');
  assert.equal(out.status, 0, out.stderr);
  return r.rows()[0].results;
}
const HIT = { wing: 'worker-b', room: 'general', source: 'fog.md', score: 0.5 };

test("a file name shared by several notes is narrowed to the one holding the hit's text", { skip: !POSIX }, (t) => {
  // The shorter line is in both notes: the longest one is what tells them apart.
  const results = twoFogNotes(t, ['Use depth.', 'The fog shader samples depth before the blur pass.']);
  assert.deepEqual(results, [{ ...HIT, paths: ['agents/worker-b/research/shaders/fog.md'] }]);
});

test("a shared file name keeps every candidate when none holds the hit's text", { skip: !POSIX }, (t) => {
  const results = twoFogNotes(t, ['A line edited away since the note was mined.']);
  assert.deepEqual(results, [{ ...HIT, paths: ['agents/worker-b/research/shaders/fog.md', 'agents/worker-b/reviews/fog.md'] }]);
});

test("a numbered line quoted in a hit's text is not counted as a hit", { skip: !POSIX }, (t) => {
  const { run, prints, rows } = rig(t);
  prints('  [1] worker-b / general', '      Source: x.md', '      Match:  0.5', '', '      The steps were:', '      [2] rebuild / retest', '');
  assert.equal(run('search', 'steps').status, 0);
  const [row] = rows();
  assert.deepEqual(row.results.map((h) => h.wing), ['worker-b']);
  assert.equal(row.hits, 1);
});

test('a score labelled with a digit in its metric name is read', { skip: !POSIX }, (t) => {
  const { run, prints, rows } = rig(t);
  prints('  [1] worker-b / general', '      Source: x.md', '      Match:  l2_sim=0.73  bm25=1.2', '');
  assert.equal(run('search', 'q').status, 0);
  assert.equal(rows()[0].results[0].score, 0.73);
});

test('the value of --since, --before or --query-task is not logged as the query', { skip: !POSIX }, (t) => {
  const { run, rows } = rig(t);
  for (const [flag, value] of [['--since', '2026-04-01'], ['--before', '2026-05-01'], ['--query-task', 'code']]) {
    assert.equal(run('search', flag, value, 'fog').status, 0);
  }
  assert.deepEqual(rows().map((r) => r.query), ['fog', 'fog', 'fog']);
});

test('other subcommands log nothing and keep their exit code', { skip: !POSIX }, (t) => {
  const { agent, run } = rig(t);
  const r = run('wake-up');
  assert.equal(r.status, 3);
  assert.match(r.stdout, /other wake-up/);
  assert.equal(fs.existsSync(path.join(agent, 'memory-search-log.jsonl')), false);
});

test("a FIFO in place of the log does not hold the agent's search open", { skip: !POSIX }, (t) => {
  const { agent, run } = rig(t);
  execFileSync('mkfifo', [path.join(agent, 'memory-search-log.jsonl')]);
  const r = run('search', 'fog');
  assert.equal(r.status, 0, `${r.signal} ${r.stderr}`);
  assert.match(r.stdout, /Source: x\.md/);
});

test('withHiveSearchLog prepends the shim dir only when it exists', { skip: !POSIX }, (t) => {
  const { home } = rig(t);
  const out = withHiveSearchLog('/usr/bin:/bin', home);
  assert.equal(out.split(path.delimiter)[0], path.join(home, 'bin', 'search-log'));
  assert.equal(withHiveSearchLog(out, home), out);
  assert.equal(withHiveSearchLog('/usr/bin', path.join(home, 'nope')), '/usr/bin');
});

test('with no real mempalace on PATH the shim exits 127 instead of running itself', { skip: !POSIX }, (t) => {
  const { runWith, shimDir } = rig(t);
  const r = runWith(`${shimDir}:/usr/bin:/bin`, 'search', 'q');
  assert.equal(r.error, undefined);
  assert.equal(r.status, 127);
  assert.match(r.stderr, /not installed/);
});

test('a shim started by a shim refuses to run', { skip: !POSIX }, (t) => {
  const { shimDir } = rig(t);
  const r = spawnSync(path.join(shimDir, 'mempalace'), ['search', 'q'], {
    encoding: 'utf8', timeout: RUN_TIMEOUT_MS, env: { PATH: '/usr/bin:/bin', HIVE_MEMPALACE_SHIM: '1' }
  });
  assert.equal(r.status, 127);
  assert.match(r.stderr, /ran itself/);
});
