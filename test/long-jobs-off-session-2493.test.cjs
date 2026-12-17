'use strict';
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

/**
 * Card 2493: long jobs do not hold a session. A worker files a Unity run (or a request_job for a
 * test suite, build or bake), ends its turn, and the result lands on the card: a jobResults entry
 * (ok, summary, verbatim failures, log path) and a card move to todo that starts a fresh session
 * whose start prompt shows the result. No [unity] mail for a card-bound run, no wait binary, and
 * the pack tells every provider to end its turn. Design: agents/bulbasaur-muek49ok/research/2493-design.md.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { UnityBroker, unityPromptText } = loadTs('src/main/unityBroker.ts');
const { startPromptText, startTaskOf } = loadTs('src/shared/dormantWake.ts');
const { getHelperMcpTools, handleHelperMcpCall } = loadTs('src/main/claudeHelper.ts');
// Not written yet when these tests went red: load on use so each test fails on its own.
const jobRunner = () => loadTs('src/main/jobRunner.ts');
const REQUEST_JOB_TOOL = 'request_job';
const countWaitCalls = (...a) => require('../scripts/job-wait-report.cjs').countWaitCalls(...a);

const LINUX = { skip: process.platform !== 'linux' };
const BASE = { dependsOn: [], createdAt: '2026-12-09T00:00:00Z', project: 'PokeCamp' };

function tmp(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }

/** A real hive with worker a1 live on card c1, and a Unity broker wired to it the way index.ts wires it. */
async function floor(t, { cards, unityScript } = {}) {
  const home = tmp('md-long-jobs-');
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'a1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => ['a1']);
  const fresh = [];
  hive.setFreshStartHook((agentId, cardId) => { fresh.push([agentId, cardId]); });
  hive.writeTasks(cards ?? [{ id: 'c1', title: 'Card', assignee: 'a1', status: 'doing', ...BASE }]);
  const root = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const proj = path.join(ws, 'Game');
  fs.mkdirSync(path.join(proj, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, unityScript ?? '#!/bin/sh\necho "fake unity" > "$6"\nexit 0\n', { mode: 0o755 });
  const queue = path.join(root, 'agents', 'a1', 'unity-requests');
  fs.mkdirSync(queue, { recursive: true });
  const waitingDuringRun = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => root,
    agent: (id) => (id === 'a1' ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: (id, subject, body) => hive.send({ to: id, act: 'inform', subject, body, requires_reply: false }, 'unity-broker'),
    log: (e) => hive.appendLog(e),
    card: (id) => hive.cardRecord(id),
    activeCardsOf: (id) => hive.activeCardsOf(id),
    jobStarted: (agentId, cardId, reqId) => {
      const ok = hive.markJobWaiting(cardId, agentId, `Unity request ${reqId} queued`);
      waitingDuringRun.push(Boolean(hive.cardRecord(cardId)?.unityBroker));
      return ok;
    },
    jobResult: (agentId, cardId, entry, move) => hive.recordJobResult({ agentId, cardId, entry, move }),
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} })
  }));
  const request = (name, body) => {
    const f = path.join(queue, name);
    fs.writeFileSync(f, JSON.stringify({ project: proj, executeMethod: 'Probe.Run', args: ['-quit'], ...body }));
    return f;
  };
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  const workerMail = () => hive.inbox('a1');
  return { hive, home, root, broker, request, card, fresh, workerMail, waitingDuringRun, queue };
}

// --- P1/P2: a Unity run ends as a card update and a fresh session that sees it ---

test('P1: a linked Unity request waits the card while it runs, then the result is a jobResults entry and a card move, not mail', LINUX, async (t) => {
  const f = await floor(t);
  const out = await f.broker.handle('a1', f.request('r1.json', {}));
  assert.equal(out.result.ok, true);
  assert.deepEqual(f.waitingDuringRun, [true], 'intake put the card on the Unity wait, so the worker can end its turn');
  const c = f.card('c1');
  assert.equal(c.status, 'todo', 'the result moves the card to todo');
  assert.equal(c.unityBroker, undefined, 'the wait ends with the result');
  assert.equal(c.jobResults.length, 1);
  const r = c.jobResults[0];
  assert.equal(r.kind, 'unity');
  assert.equal(r.ok, true);
  assert.match(r.summary, /r1/);
  assert.ok(r.resultPath && r.resultPath.endsWith('result.json'));
  assert.ok('logPath' in r);
  assert.deepEqual(f.fresh, [['a1', 'c1']], 'one fresh session on the card');
  assert.equal(f.workerMail().filter((m) => /\[unity\]/.test(m.subject)).length, 0, 'no [unity] mail for a card-bound run');
});

test('P2: the fresh session\'s start prompt carries the card\'s job result', LINUX, async (t) => {
  const f = await floor(t, { unityScript: '#!/bin/sh\necho "fake unity" > "$6"\nexit 3\n' });
  await f.broker.handle('a1', f.request('r1.json', {}));
  const c = f.card('c1');
  const text = startPromptText({ isGod: false, memoryPath: '/h/a/memory.md', archivePath: '/h/a/memory-archive.md', memoryChars: 0,
    myTasksPath: '/h/a/my-tasks.md', tasksPath: '/h/tasks.json', inboxDir: '/h/a/inbox', messages: [], tasks: [startTaskOf(c)] });
  const r = c.jobResults[0];
  assert.equal(r.ok, false);
  assert.ok(text.includes(r.summary), 'the summary is in the start prompt');
  assert.ok(text.includes(r.resultPath), 'the result path is in the start prompt');
});

test('P3: of two requests on one card, only the last result moves the card', LINUX, async (t) => {
  const f = await floor(t);
  const r1 = f.request('r1.json', { cardId: 'c1' });
  f.request('r2.json', { cardId: 'c1' });
  await f.broker.handle('a1', r1);
  assert.equal(f.card('c1').jobResults.length, 1);
  assert.notEqual(f.card('c1').status, 'todo', 'r2 still queued: the card keeps waiting');
  assert.deepEqual(f.fresh, []);
  await f.broker.handle('a1', path.join(f.queue, 'r2.json'));
  assert.equal(f.card('c1').jobResults.length, 2);
  assert.equal(f.card('c1').status, 'todo');
  assert.deepEqual(f.fresh, [['a1', 'c1']]);
});

test('P4: a request refused at intake lands on the card with the reason', LINUX, async (t) => {
  const f = await floor(t);
  const out = await f.broker.handle('a1', f.request('bad.json', { cardId: 'c1', executeMethod: 'not a method;' }));
  assert.equal(out.result.ok, false);
  const c = f.card('c1');
  assert.equal(c.status, 'todo');
  assert.equal(c.jobResults[0].ok, false);
  assert.ok(c.jobResults[0].summary.length > 0);
});

test('P5: a card done before the result is left alone; the worker gets the information as mail', LINUX, async (t) => {
  const f = await floor(t, { cards: [{ id: 'c1', title: 'Card', assignee: 'a1', status: 'done', ...BASE }, { id: 'c2', title: 'Other', assignee: 'a1', status: 'doing', ...BASE }] });
  await f.broker.handle('a1', f.request('r1.json', { cardId: 'c1' }));
  assert.equal(f.card('c1').status, 'done');
  assert.equal(f.card('c1').jobResults, undefined);
  assert.deepEqual(f.fresh, []);
  assert.equal(f.workerMail().filter((m) => /\[unity\]/.test(m.subject)).length, 1);
});

test('P8: recording the same result twice adds one entry and moves the card once', async (t) => {
  const f = await floor(t);
  const entry = { id: 'r1', kind: 'unity', ok: true, summary: 'Unity request r1 finished', logPath: null, resultPath: '/x/r1/result.json', durationSec: 1, at: '2026-12-09T18:00:00Z' };
  assert.equal(f.hive.recordJobResult({ agentId: 'a1', cardId: 'c1', entry, move: true }), 'moved');
  assert.equal(f.hive.recordJobResult({ agentId: 'a1', cardId: 'c1', entry, move: true }), 'not-applied');
  assert.equal(f.card('c1').jobResults.length, 1);
  assert.deepEqual(f.fresh, [['a1', 'c1']]);
});

test('jobResults keeps the newest entries only', async (t) => {
  const f = await floor(t);
  for (let i = 0; i < 15; i++) {
    f.hive.recordJobResult({ agentId: 'a1', cardId: 'c1', move: false,
      entry: { id: 'r' + i, kind: 'command', ok: true, summary: 's' + i, logPath: null, resultPath: '/x/r' + i + '/result.json', durationSec: 1, at: '2026-12-09T18:00:00Z' } });
  }
  const ids = f.card('c1').jobResults.map((r) => r.id);
  assert.ok(ids.length <= 10);
  assert.equal(ids[ids.length - 1], 'r14');
});

// --- P9/P10: request_job runs long work outside the session and reports the same way ---

/** A JobRunner over the floor's hive with a pass-through jail. */
function runnerFor(f, over = {}) {
  return new (jobRunner().JobRunner)({
    hiveRoot: () => f.root,
    agentCwd: () => f.home,
    wrap: (_agentId, argv) => ({ file: argv[0], args: argv.slice(1) }),
    card: (id) => f.hive.cardRecord(id),
    activeCardsOf: (id) => f.hive.activeCardsOf(id),
    jobStarted: (agentId, cardId, jobId) => f.hive.markJobWaiting(cardId, agentId, `job ${jobId} queued`),
    jobResult: (agentId, cardId, entry, move) => f.hive.recordJobResult({ agentId, cardId, entry, move }),
    notify: (id, subject, body) => f.hive.send({ to: id, act: 'inform', subject, body, requires_reply: false }, 'job-runner'),
    log: (e) => f.hive.appendLog(e),
    ...over
  });
}

const agentDirOf = (f) => path.join(f.root, 'agents', 'a1');

test('P9: request_job is a camp_helper tool and tells the worker to end its turn', () => {
  const tool = getHelperMcpTools().find((x) => x.name === REQUEST_JOB_TOOL);
  assert.ok(tool, 'request_job is offered to workers');
  for (const k of ['cardId', 'kind', 'command']) assert.ok(k in tool.inputSchema.properties, k);
});

test('P9: a failing suite requested with request_job lands its failures on the card verbatim and starts a fresh session', async (t) => {
  const f = await floor(t);
  const script = 'console.log("ok 1 - widget loads"); console.log("not ok 2 - widget breaks: expected 3, got 4"); process.exit(1)';
  const res = await handleHelperMcpCall(REQUEST_JOB_TOOL, { cardId: 'c1', kind: 'test', command: [process.execPath, '-e', script] },
    { agentDir: agentDirOf(f), cwd: f.home, run: async () => ({ code: 0, stdout: '' }), resolvePlan: async () => ({ candidates: [] }) });
  assert.ok(!res.isError, res.content[0].text);
  assert.match(res.content[0].text, /end your turn/i);
  assert.equal(f.card('c1').status, 'doing', 'filing runs nothing in the session');
  const runner = runnerFor(f);
  await runner.tick();
  await runner.settled();
  const c = f.card('c1');
  assert.equal(c.status, 'todo');
  const r = c.jobResults.at(-1);
  assert.equal(r.kind, 'test');
  assert.equal(r.ok, false);
  assert.ok(r.failures.includes('not ok 2 - widget breaks: expected 3, got 4'), 'failures verbatim');
  assert.ok(r.failures.length <= jobRunner().JOB_FAILURE_TAIL_CHARS);
  assert.ok(fs.existsSync(r.logPath), 'full output kept on disk');
  assert.deepEqual(f.fresh, [['a1', 'c1']]);
  assert.equal(f.workerMail().length, 0, 'no mail: the card carries it');
});

test('P9: a job runs through the agent jail wrapper', async (t) => {
  const f = await floor(t);
  const wrapped = [];
  await handleHelperMcpCall(REQUEST_JOB_TOOL, { cardId: 'c1', kind: 'build', command: [process.execPath, '-e', 'process.exit(0)'] },
    { agentDir: agentDirOf(f), cwd: f.home, run: async () => ({ code: 0, stdout: '' }), resolvePlan: async () => ({ candidates: [] }) });
  const runner = runnerFor(f, { wrap: (agentId, argv) => { wrapped.push(agentId); return { file: argv[0], args: argv.slice(1) }; } });
  await runner.tick();
  await runner.settled();
  assert.deepEqual(wrapped, ['a1']);
  assert.equal(f.card('c1').jobResults.at(-1).ok, true);
});

test('P10: request_job kind unity goes to the Unity broker queue, not the job runner', async (t) => {
  const f = await floor(t);
  const res = await handleHelperMcpCall(REQUEST_JOB_TOOL, { cardId: 'c1', kind: 'unity', spec: { project: 'Game', executeMethod: 'Probe.Run', args: ['-quit'] } },
    { agentDir: agentDirOf(f), cwd: f.home, run: async () => ({ code: 0, stdout: '' }), resolvePlan: async () => ({ candidates: [] }) });
  assert.ok(!res.isError, res.content[0].text);
  const queued = fs.readdirSync(f.queue).filter((x) => x.endsWith('.json'));
  assert.equal(queued.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.queue, queued[0]), 'utf8')).cardId, 'c1');
  const jobs = path.join(agentDirOf(f), 'job-requests');
  assert.ok(!fs.existsSync(jobs) || fs.readdirSync(jobs).filter((x) => x.endsWith('.json')).length === 0);
});

// --- P7: a job cut off by a Camp restart still reports to its card ---

test('P7: a job left running by a Camp that quit finishes failed on recovery and moves its card once', async (t) => {
  const f = await floor(t);
  const running = path.join(agentDirOf(f), 'job-requests', '.running');
  fs.mkdirSync(running, { recursive: true });
  fs.writeFileSync(path.join(running, 'j1.json'), JSON.stringify({ cardId: 'c1', kind: 'test', command: ['true'] }));
  f.hive.markJobWaiting('c1', 'a1', 'job j1 queued');
  const runner = runnerFor(f);
  await runner.recover();
  await runner.recover();
  const c = f.card('c1');
  assert.equal(c.status, 'todo');
  assert.equal(c.jobResults.length, 1);
  assert.equal(c.jobResults[0].ok, false);
  assert.match(c.jobResults[0].summary, /restart/i);
  assert.deepEqual(f.fresh, [['a1', 'c1']]);
});

// --- P11/P12: the waiting path is gone ---

test('P11: the pack tells every provider to end its turn after a request and never to wait', async (t) => {
  const unity = unityPromptText('/a/unity-requests', '/s/unity-results', null);
  assert.doesNotMatch(unity, /hive-unity-wait/);
  assert.doesNotMatch(unity, /\bwait with\b/i);
  assert.match(unity, /end your turn/i);
  const home = tmp('md-pack-');
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = prevHome; rmTree(home); });
  const hive = new HiveManager(() => home);
  const claude = await hive.ensureAgent({ id: 'cl1', name: 'L', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'cw1', name: 'C', provider: 'codex', cwd: home });
  const codexPack = fs.readFileSync(path.join(home, 'hive', 'agents', 'cw1', '.codex', 'AGENTS.md'), 'utf8');
  for (const [who, text] of [['claude', claude.args.join('\n')], ['codex', codexPack]]) {
    assert.doesNotMatch(text, /hive-unity-wait/, who);
    assert.doesNotMatch(text, /\[unity\] <reqId> finished/, `${who}: the card, not a mail, brings the result`);
  }
});

test('P12: no hive-unity-wait on a worker\'s PATH, and a stale one from an older Camp is removed', async (t) => {
  const home = tmp('md-no-wait-bin-');
  t.after(() => rmTree(home));
  const runtime = path.join(home, 'hive', 'bin', 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, 'hive-unity-wait'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'hive', 'bin', 'hive-unity-wait.cjs'), '', 'utf8');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'a1', name: 'Worker', provider: 'claude', cwd: home });
  assert.equal(fs.existsSync(path.join(runtime, 'hive-unity-wait')), false);
  assert.equal(fs.existsSync(path.join(home, 'hive', 'bin', 'hive-unity-wait.cjs')), false);
  assert.ok(fs.existsSync(path.join(runtime, 'hive-card')), 'the other runtime tools are still installed');
});

// --- P13: measure calls spent waiting ---

test('P13: the wait report counts waiting calls before and after the split', () => {
  const call = (ts, command) => JSON.stringify({ timestamp: ts, type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } });
  const lines = [
    call('2026-12-08T10:00:00Z', 'hive-unity-wait /s/unity-results/r1'),
    call('2026-12-08T10:05:00Z', 'until [ -e /s/unity-results/r1/result.json ]; do sleep 10; done'),
    call('2026-12-08T10:06:00Z', 'git status'),
    call('2026-12-10T10:00:00Z', 'hive-unity-wait /s/unity-results/r2'),
    call('2026-12-10T10:01:00Z', 'npm test')
  ];
  const report = countWaitCalls(lines, { split: '2026-12-09T00:00:00Z' });
  assert.deepEqual(report, { before: 2, after: 1 });
});

// --- Review round 1 blockers ---

test('R1: a Codex worker\'s camp_helper server gets AGENT_DIR, so request_job can find the agent folder', async (t) => {
  const f = await floor(t);
  const toml = f.hive.withClaudeHelperServer('', 'a1', f.home);
  assert.match(toml, /AGENT_DIR/, toml);
  assert.ok(toml.includes(JSON.stringify(path.join(f.root, 'agents', 'a1')).slice(1, -1)), toml);
});

test('R2: a job whose spawn throws synchronously finishes once, frees its slot, and settled() resolves', async (t) => {
  const f = await floor(t);
  const dir = path.join(agentDirOf(f), 'job-requests');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ cardId: 'c1', kind: 'test', command: [process.execPath + '\u0000x', '-e', '1'] }));
  const runner = runnerFor(f);
  await runner.tick();
  const settled = await Promise.race([runner.settled().then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]);
  assert.equal(settled, true, 'settled() hung');
  assert.equal(runner.running.size, 0, 'the slot is freed');
  const r = f.card('c1').jobResults.at(-1);
  assert.equal(r.ok, false);
  assert.match(r.summary, /could not start/);
});

test('R4: a finish() that throws after a job ran still frees the slot and settled() resolves', async (t) => {
  const f = await floor(t);
  const dir = path.join(agentDirOf(f), 'job-requests');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ok.json'), JSON.stringify({ cardId: 'c1', kind: 'test', command: [process.execPath, '-e', '1'] }));
  const runner = runnerFor(f, { log: (e) => { if (e.kind === 'job-run') throw new Error('disk full'); } });
  await runner.tick();
  const settled = await Promise.race([runner.settled().then(() => true), new Promise((r) => setTimeout(() => r(false), 5000))]);
  assert.equal(settled, true, 'settled() hung');
  assert.equal(runner.running.size, 0, 'the slot is freed');
});

test('R6 (card lo9apw): a finish() that throws before result.json is written still puts a failed result on the card', async (t) => {
  const f = await floor(t);
  const dir = path.join(agentDirOf(f), 'job-requests');
  fs.mkdirSync(dir, { recursive: true });
  const blocker = path.join(f.root, 'agents', 'a1', 'job-results', 'ok', 'result.json');
  fs.writeFileSync(path.join(dir, 'ok.json'), JSON.stringify({ cardId: 'c1', kind: 'test', command: [process.execPath, '-e', `require('fs').mkdirSync(${JSON.stringify(blocker)}, { recursive: true })`] }));
  const logs = [];
  const runner = runnerFor(f, { log: (e) => logs.push(e) });
  await runner.tick();
  await runner.settled();
  assert.ok(logs.some((e) => e.kind === 'job-finish-failed'), 'the write really failed');
  const r = f.card('c1').jobResults?.at(-1);
  assert.ok(r, 'the waiting card got no job result');
  assert.equal(r.ok, false);
  assert.match(r.summary, /could not record|finish/i);
  assert.equal(runner.running.size, 0);
  // Review send-back 1: the sole job's own request must not keep the card waiting. The result moves it off blocked (a fresh
  // session can start) and the .running request is archived, so recover() does not redeliver it at the next start.
  assert.equal(f.card('c1').status, 'todo', 'the waiting card was moved on by the failed result');
  const running = path.join(dir, '.running', 'ok.json');
  assert.equal(fs.existsSync(running), false, 'the request left .running');
  assert.ok(fs.existsSync(path.join(dir, '.failed', 'ok.json')), 'and was archived to .failed');
  assert.equal(fs.existsSync(path.join(dir, '.done', 'ok.json')), false, 'not to .done');
});

test('R5: a finish() that throws on a job that could not start does not reject or leak', async (t) => {
  const f = await floor(t);
  const dir = path.join(agentDirOf(f), 'job-requests');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ cardId: 'c1', kind: 'test', command: [process.execPath + '\u0000x', '-e', '1'] }));
  const runner = runnerFor(f, { log: (e) => { if (e.kind === 'job-run') throw new Error('disk full'); } });
  await runner.tick();
  assert.equal(runner.running.size, 0);
  await runner.settled();
});

test('R3: a request that names no card is linked to the agent\'s one active card, and the link is written to the running request', async (t) => {
  const f = await floor(t);
  const dir = path.join(agentDirOf(f), 'job-requests');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'nocard.json'), JSON.stringify({ kind: 'test', command: [process.execPath, '-e', 'setTimeout(() => {}, 1500)'] }));
  const runner = runnerFor(f);
  await runner.tick();
  const running = JSON.parse(fs.readFileSync(path.join(dir, '.running', 'nocard.json'), 'utf8'));
  assert.equal(running.cardId, 'c1', 'a restart reading this file finds the card');
  await runner.settled();
  assert.equal(f.card('c1').jobResults.at(-1).ok, true);
});

// --- Runaway bound: a job can neither spin Camp's wait nor outlive the cgroup scope Camp put it in ---

function queueJob(f, name, body) {
  const dir = path.join(agentDirOf(f), 'job-requests');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify({ cardId: 'c1', kind: 'test', ...body }));
}

test('B1: settled() awaits a stuck entry once instead of spinning the microtask queue forever', async () => {
  const script = `
    const loadTs = require(${JSON.stringify(path.join(__dirname, '..', 'test-support', 'load-ts.cjs'))});
    const { JobRunner } = loadTs('src/main/jobRunner.ts');
    const r = new JobRunner({ hiveRoot: () => null });
    r.running.set('a/j', { agentId: 'a', jobId: 'j', done: Promise.resolve() });
    r.settled().then(() => { console.log('SETTLED'); process.exit(0); });
  `;
  const out = require('node:child_process').spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), timeout: 15000, killSignal: 'SIGKILL', encoding: 'utf8' });
  assert.match(out.stdout, /SETTLED/, 'settled() spun: ' + (out.error || out.stderr));
});

test('B2: a job runs inside the scope Camp names for it, and the scope is killed when the job ends', LINUX, async (t) => {
  const f = await floor(t);
  const seen = { scoped: [], killed: [] };
  queueJob(f, 'j1', { command: [process.execPath, '-e', '1'] });
  const runner = runnerFor(f, {
    scope: (unit, file, args) => { seen.scoped.push(unit); return { file, args }; },
    killScope: (unit) => { seen.killed.push(unit); }
  });
  await runner.tick();
  await runner.settled();
  assert.deepEqual(seen.scoped, ['camp-job-a1-j1']);
  assert.ok(seen.killed.includes('camp-job-a1-j1'), 'the scope is swept when the job exits, so reparented children die with it');
});

test('B3: a job past its timeout has its whole scope killed, not only the process group', LINUX, async (t) => {
  const f = await floor(t);
  const killed = [];
  queueJob(f, 'slow', { command: ['sleep', '30'], timeoutSec: 1 });
  const runner = runnerFor(f, { killScope: (unit) => { killed.push(unit); } });
  await runner.tick();
  await runner.settled();
  assert.match(f.card('c1').jobResults.at(-1).summary, /timed out/);
  assert.ok(killed.includes('camp-job-a1-slow'));
});

test('B4: a Camp that restarts kills the scope of a job it left running before reporting it failed', LINUX, async (t) => {
  const f = await floor(t);
  const run = path.join(agentDirOf(f), 'job-requests', '.running');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'old.json'), JSON.stringify({ cardId: 'c1', kind: 'test', command: ['true'] }));
  const killed = [];
  await runnerFor(f, { killScope: (unit) => { killed.push(unit); } }).recover();
  assert.deepEqual(killed, ['camp-job-a1-old']);
});

test('B5: killAll kills every running job scope (Camp quitting)', async () => {
  const killed = [];
  const r = new (jobRunner().JobRunner)({ hiveRoot: () => null, killScope: (u) => { killed.push(u); } });
  r.running.set('a1/j1', { agentId: 'a1', jobId: 'j1', done: new Promise(() => {}) });
  r.killAll();
  assert.deepEqual(killed, ['camp-job-a1-j1']);
});

test('B6: the job scope sits in the agents slice with the agent caps and a derivable unit name', () => {
  const s = loadTs('src/main/agentScope.ts');
  assert.equal(s.jobScopeUnit('a b', 'j/1'), 'camp-job-a-b-j-1');
  const p = s.jobScopePrefix('camp-job-x');
  assert.ok(p.includes('--unit=camp-job-x') && p.includes('--slice=agents.slice') && p.some((a) => a.startsWith('--property=MemoryMax=')));
  assert.equal(p.at(-1), '--');
});
