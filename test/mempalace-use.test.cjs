'use strict';
// Whether an agent opened a note `mempalace search` returned (mempalaceUse.ts, through HookServer),
// and the totals `<hive>/bin/mempalace-report` prints from the same log.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const POSIX = process.platform !== 'win32';
const RUN_TIMEOUT_MS = 10000;
const NOTE = 'agents/worker-b/research/shader.md';

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mempalace-use-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'worker-a', name: 'A', provider: 'claude', cwd: home });
  const root = path.join(home, 'hive');
  const log = path.join(root, 'agents', 'worker-a', 'memory-search-log.jsonl');
  let server = new HookServer(hive, () => null, () => ({ notifications: false }));
  const fire = (event, tool_name, tool_input, session_id = 's1') => server.handle({
    hook_event_name: event, agent_id: 'worker-a', session_id, cwd: home, tool_name, tool_input
  });
  const call = async (tool, input, session) => {
    await fire('PreToolUse', tool, input, session);
    await fire('PostToolUse', tool, input, session);
  };
  const put = (row) => fs.appendFileSync(log, JSON.stringify(row) + '\n');
  /** The row the shim writes, with no hook run around it: a search nothing ties to a session. */
  const untied = (id, paths, over = {}) => put({ id, ts: new Date().toISOString(), agent: 'worker-a', card: 'c1', engine: 'claude', model: 'sonnet',
    query: id, queryLen: id.length, hits: 1,
    results: [{ wing: 'worker-b', room: 'general', source: path.basename(paths[0]), paths, score: 0.5 }], exitCode: 0, ...over });
  /** A search the way it happens live: the shim appends its row while the shell call runs. */
  const search = async (id, paths, over, session) => {
    const input = { command: `mempalace search "${id}"` };
    await fire('PreToolUse', 'Bash', input, session);
    untied(id, paths, over);
    await fire('PostToolUse', 'Bash', input, session);
  };
  const rows = (kind) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
    .filter((r) => r.kind === kind);
  const restart = () => { server = new HookServer(hive, () => null, () => ({ notifications: false })); };
  const palace = () => fs.mkdirSync(path.join(home, 'palace'), { recursive: true });
  const report = (...args) => spawnSync(path.join(root, 'bin', 'mempalace-report'), args, {
    encoding: 'utf8', timeout: RUN_TIMEOUT_MS, killSignal: 'SIGKILL', env: { PATH: '/usr/bin:/bin', HIVE_ROOT: root }
  });
  const totals = () => {
    const out = report('--days', '7', '--json');
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  };
  const grep = (note) => ({ command: `grep -n shader ${path.join(root, note)}` });
  return { home, root, log, call, put, untied, search, rows, restart, palace, report, totals, grep };
}
const ARCHIVE = 'agents/worker-b/memory-archive.md';

test('a Read of a returned note later in the session marks the search used, once', async (t) => {
  const { root, call, search, rows } = await floor(t);
  await search('q1', [NOTE]);
  assert.deepEqual(rows('session').map((r) => [r.search, r.session]), [['q1', 's1']]);
  assert.equal(rows('use').length, 0, 'the search alone is not a use');
  await call('Read', { file_path: path.join(root, 'agents/worker-b/memory.md') });
  assert.equal(rows('use').length, 0, 'another file is not a use');
  await call('Read', { file_path: path.join(root, NOTE) });
  await call('Read', { file_path: path.join(root, NOTE) });
  assert.deepEqual(rows('use').map((r) => [r.search, r.session, r.path, r.via]), [['q1', 's1', NOTE, 'read']]);
});

test('a Read in another session does not mark the search', async (t) => {
  const { root, call, search, rows } = await floor(t);
  await search('q1', [NOTE]);
  await call('Read', { file_path: path.join(root, NOTE) }, 's2');
  assert.deepEqual(rows('session').map((r) => [r.search, r.session]), [['q1', 's1']]);
  assert.equal(rows('use').length, 0);
});

test('a search left untied by an earlier session is not claimed by the next one', async (t) => {
  const { root, call, untied, rows, palace, grep } = await floor(t);
  palace();
  await call('Read', { file_path: path.join(root, 'agents/worker-b/memory.md') });
  untied('q1', [NOTE]);
  await call('Read', { file_path: path.join(root, NOTE) }, 's2');
  await call('Bash', grep(ARCHIVE), 's2');
  assert.deepEqual(rows('grep').map((r) => [r.session, r.target]), [['s2', ARCHIVE]]);
  assert.equal(rows('session').length, 0);
  assert.equal(rows('use').length, 0);
});

test('a session that outlives a Camp restart still marks its earlier search', async (t) => {
  const { root, call, search, rows, restart } = await floor(t);
  await search('q1', [NOTE]);
  restart();
  await call('Read', { file_path: path.join(root, NOTE) });
  assert.deepEqual(rows('use').map((r) => [r.search, r.path]), [['q1', NOTE]]);
});

test('a note opened before a Camp restart is not marked again after it', async (t) => {
  const { root, call, search, rows, restart } = await floor(t);
  await search('q1', [NOTE]);
  await call('Read', { file_path: path.join(root, NOTE) });
  assert.equal(rows('use').length, 1);
  restart();
  await call('Read', { file_path: path.join(root, NOTE) });
  assert.equal(rows('use').length, 1);
});

test('a shell read counts; a write, a longer file name and the own memory.md do not', async (t) => {
  const { root, call, search, rows } = await floor(t);
  await search('q1', [NOTE, 'agents/worker-a/memory.md']);
  await call('Bash', { command: `cat ${path.join(root, NOTE)}.bak` });
  await call('Bash', { command: `cat notes.txt >> ${path.join(root, NOTE)}` });
  await call('Read', { file_path: path.join(root, 'agents/worker-a/memory.md') });
  assert.equal(rows('use').length, 0);
  await call('Bash', { command: `sed -n 1,40p ${path.join(root, NOTE)}` });
  assert.deepEqual(rows('use').map((r) => [r.path, r.via]), [[NOTE, 'shell']]);
});

test('grepping mined notes with no search first is logged once a session, and only with a palace', async (t) => {
  const { root, call, rows, palace, grep } = await floor(t);
  await call('Bash', grep(ARCHIVE));
  assert.equal(rows('grep').length, 0, 'no palace to search');
  palace();
  await call('Bash', { command: 'grep -n shader src/main.ts' });
  assert.equal(rows('grep').length, 0);
  await call('Bash', grep(ARCHIVE));
  await call('Grep', { pattern: 'shader', path: path.join(root, 'agents/worker-b/research') });
  assert.deepEqual(rows('grep').map((r) => [r.session, r.target]), [['s1', ARCHIVE]]);
});

test('a command that only names mined notes, without grepping them, is not logged', { skip: !POSIX }, async (t) => {
  const { root, call, rows, palace } = await floor(t);
  palace();
  const commands = [
    'grep -rn TODO src > $AGENT_DIR/research/todo.txt',
    'grep -rn TODO src | tee -a $AGENT_DIR/research/todo.txt',
    `cat > $AGENT_DIR/research/plan.md <<'EOF'\nrun grep -rn TODO ${path.join(root, ARCHIVE)}\nEOF`,
    'grep -rn agents/worker-b/research src',
    'grep -rn TODO src && ls $AGENT_DIR/research',
    'echo $AGENT_DIR/research | grep research',
    'git commit -m "grep agents/worker-b/research"'
  ];
  for (const [i, command] of commands.entries()) {
    await call('Bash', { command }, `s${i}`);
    assert.deepEqual(rows('grep'), [], command);
  }
});

test('mined notes that reach a grep by pipe, redirect, wrapper or cd are logged', { skip: !POSIX }, async (t) => {
  const { root, call, rows, palace } = await floor(t);
  palace();
  const archive = path.join(root, ARCHIVE);
  const commands = [
    `cat ${archive} | grep -i shader`,
    `grep shader < ${archive}`,
    'find $AGENT_DIR/research -name "*.md" | xargs grep -l shader',
    'find $AGENT_DIR/research -name "*.md" -exec grep -l shader {} +',
    `LC_ALL=C grep -e shader ${archive}`,
    `bash -c "grep shader ${archive}"`,
    'cd $AGENT_DIR/research && rg shader',
    'for f in $AGENT_DIR/research/*.md; do grep -l shader "$f"; done'
  ];
  for (const [i, command] of commands.entries()) {
    await call('Bash', { command }, `s${i}`);
    assert.equal(rows('grep').length, i + 1, command);
  }
});

test('a heredoc that only names a returned note is not a use', { skip: !POSIX }, async (t) => {
  const { root, call, search, rows } = await floor(t);
  await search('q1', [NOTE]);
  await call('Bash', { command: `cat > out.md <<'EOF'\nsee ${path.join(root, NOTE)}\nEOF` });
  assert.equal(rows('use').length, 0);
});

test('grepping a note whose name contains mempalace is logged', async (t) => {
  const { call, rows, palace, grep } = await floor(t);
  palace();
  await call('Bash', grep('agents/worker-b/research/mempalace-search.md'));
  assert.deepEqual(rows('grep').map((r) => r.target), ['agents/worker-b/research']);
});

test('grepping mined notes after a search in the session is not logged', async (t) => {
  const { call, search, rows, restart, palace, grep } = await floor(t);
  palace();
  await search('q1', [NOTE]);
  await call('Bash', grep(ARCHIVE));
  restart();
  await call('Bash', grep(ARCHIVE));
  assert.equal(rows('session').length, 1);
  assert.equal(rows('grep').length, 0);
});

test('a grep logged before a Camp restart is not logged again after it', async (t) => {
  const { call, rows, restart, palace, grep } = await floor(t);
  palace();
  await call('Bash', grep(ARCHIVE));
  assert.equal(rows('grep').length, 1);
  restart();
  await call('Bash', grep(ARCHIVE));
  assert.equal(rows('grep').length, 1);
});

test('a link in place of the log is never written through', { skip: !POSIX }, async (t) => {
  const { home, log, call, rows, palace, grep } = await floor(t);
  palace();
  const outside = path.join(home, 'outside.txt');
  fs.writeFileSync(outside, 'keep\n');
  fs.symlinkSync(outside, log);
  await call('Bash', grep(ARCHIVE));
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep\n');
  // The same call does log once the link is gone.
  fs.unlinkSync(log);
  await call('Bash', grep(ARCHIVE), 's2');
  assert.equal(rows('grep').length, 1);
});

test('a relative name after cd counts as that folder\'s note', { skip: !POSIX }, async (t) => {
  const { root, call, search, rows } = await floor(t);
  const notes = [NOTE, 'agents/worker-b/research/fog.md', 'agents/worker-a/research/own.md', 'agents/worker-b/reviews/r.md'];
  await search('q1', notes);
  await call('Bash', { command: `cd ${path.join(root, 'agents/worker-b/research')} && cat shader.md` });
  await call('Bash', { command: `cd ${path.join(root, 'agents/worker-b')} && cd research && bash -c 'head ./fog.md'` });
  await call('Bash', { command: 'cd -P $AGENT_DIR && sed -n 1p < research/own.md' });
  await call('Bash', { command: `cd ${root}/agents/worker-b/research; tail ../reviews/r.md` });
  assert.deepEqual(rows('use').map((r) => r.path), notes);
});

test('a relative grep after cd into the notes is a miss', { skip: !POSIX }, async (t) => {
  const { root, call, rows, palace } = await floor(t);
  palace();
  const commands = [
    'cd $AGENT_DIR && grep -n foo memory-archive.md',
    `cd ${path.join(root, 'agents/worker-b')} && grep -rn foo research`,
    'cd "${AGENT_DIR}" && cat memory-archive.md | grep foo',
    `cd ${path.join(root, 'agents')} && for f in worker-b/reviews/*.md; do grep -l foo "$f"; done`
  ];
  for (const [i, command] of commands.entries()) {
    await call('Bash', { command }, `s${i}`);
    assert.equal(rows('grep').length, i + 1, command);
  }
  // Leaving the folder ends it.
  await call('Bash', { command: 'cd $AGENT_DIR && cd - && grep -n foo memory-archive.md' }, 'left');
  assert.equal(rows('grep').length, commands.length);
});

// In a child process: an open that waits on a pipe would freeze this test's own event loop.
test('a FIFO in place of the log neither blocks the hook or report nor is written to', { skip: !POSIX }, async (t) => {
  const { home, root, log, palace, report, grep } = await floor(t);
  palace();
  execFileSync('mkfifo', [log]);
  const call = { hiveRoot: root, agentId: 'worker-a', sessionId: 's1', event: 'PostToolUse', tool: 'Bash', input: grep(ARCHIVE), cwd: home };
  const loader = JSON.stringify(require.resolve('../test-support/load-ts.cjs'));
  const script = `const { MempalaceUse } = require(${loader})('src/main/mempalaceUse.ts');
    new MempalaceUse().observe(${JSON.stringify(call)});`;
  const observe = () => spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: RUN_TIMEOUT_MS, killSignal: 'SIGKILL' });
  const alone = observe();
  assert.equal(alone.status, 0, `no reader: ${alone.signal} ${alone.stderr}`);
  const reader = fs.openSync(log, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  t.after(() => fs.closeSync(reader));
  const read = observe();
  assert.equal(read.status, 0, `with a reader: ${read.signal} ${read.stderr}`);
  assert.equal(fs.readSync(reader, Buffer.alloc(1)), 0, 'nothing went into the pipe');
  const totalled = report('--json');
  assert.equal(totalled.status, 0, `${totalled.signal} ${totalled.stderr}`);
});

test('mempalace-report prints the use rate, queries, unused notes and palace size', { skip: !POSIX }, async (t) => {
  const { home, root, put, call, search, palace, report, totals } = await floor(t);
  const other = 'agents/worker-b/reviews/old.md';
  const empty = report();
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /no search can be judged yet/);

  await search('q1', [NOTE], { query: 'Shader  bug' });
  await call('Read', { file_path: path.join(root, NOTE) });
  await search('q2', [other], { query: 'shader bug' });
  // Outside the window, and a row from before hits were logged.
  put({ id: 'old', ts: '2020-01-01T00:00:00.000Z', agent: 'worker-a', query: 'ancient', results: [] });
  put({ ts: new Date().toISOString(), agent: 'worker-a', queryLen: 4, hits: 2, exitCode: 0 });
  palace();
  fs.writeFileSync(path.join(home, 'palace', 'chroma.sqlite3'), Buffer.alloc(1024 * 1024));

  const r = totals();
  assert.deepEqual([r.searches, r.judged, r.used, r.useRate], [3, 2, 1, 0.5]);
  assert.equal(r.perAgentDay.reduce((n, d) => n + d.searches, 0), 3);
  assert.equal(r.perAgentDay[0].agent, 'worker-a');
  assert.deepEqual(r.topQueries, [{ query: 'shader bug', searches: 2 }]);
  assert.deepEqual(r.neverUsed, [{ source: other, returned: 1 }]);
  assert.deepEqual(r.byModel, [{ model: 'sonnet', judged: 2, used: 1 }]);
  assert.equal(r.palaceBytes, 1024 * 1024);

  const text = report('--days', '7');
  assert.match(text.stdout, /Hit-use rate: 50% \(1 of 2 searches/);
  assert.match(text.stdout, /Palace size: 1\.0 MB of the 200 MB cap/);
  assert.equal(report('--days', 'soon').status, 2);
});

test('a search never tied to a session is left out of the use rate', { skip: !POSIX }, async (t) => {
  const { root, call, search, untied, report, totals } = await floor(t);
  await search('q1', [NOTE]);
  await call('Read', { file_path: path.join(root, NOTE) });
  untied('q2', ['agents/worker-b/reviews/old.md']);

  const r = totals();
  assert.deepEqual([r.searches, r.judged, r.used, r.useRate], [2, 1, 1, 1]);
  assert.deepEqual(r.neverUsed, []);
  assert.match(report('--days', '7').stdout, /^Not judged: 1 \(.*session/m);
});

test('rows from before hits were logged are skipped by the hooks and left out of the use rate', { skip: !POSIX }, async (t) => {
  const { root, call, put, search, rows, totals } = await floor(t);
  // The shape the logger wrote before this card: a hit count, no id and no hit detail.
  put({ ts: new Date().toISOString(), agent: 'worker-a', queryLen: 4, hits: 2, exitCode: 0 });
  await search('q1', [NOTE]);
  await call('Read', { file_path: path.join(root, NOTE) });
  assert.deepEqual(rows('session').map((r) => r.search), ['q1']);
  assert.equal(rows('use').length, 1);

  const r = totals();
  assert.deepEqual([r.searches, r.judged, r.used, r.useRate], [2, 1, 1, 1]);
});
