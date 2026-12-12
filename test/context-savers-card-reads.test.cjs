'use strict';

// Card task-20261208092826-2395 step 2: narrower administrative reads.
// - my-tasks.md gives a card the worker cannot start yet (blocked, or waiting on an
//   undone dependency) its headline only; its description, notes and last ask come back
//   when it becomes workable.
// - `hive-card <id>` (on every agent's PATH in <hive>/bin/runtime) prints one card's
//   working fields, with long notes and briefs cut to their newest part, instead of the
//   whole JSON a jq select returns (difficultyHistory, claims, merge reviews, every Q&A).
//   `hive-card <id> --full` still prints the whole card.
// - The start message, rule 5 and PROTOCOL.md name hive-card, not jq.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { renderTaskView } = loadTs('src/main/taskViews.ts');
const { startPromptText } = loadTs('src/shared/dormantWake.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const JQ_CARD = /jq '\.tasks\[\] \| select/;

// ── my-tasks.md ──────────────────────────────────────────────────────────────

const card = (id, status, extra = {}) => ({ id, title: `Title ${id}`, assignee: 'grook', status, dependsOn: [], ...extra });
const ledger = [
  card('live', 'doing', { description: 'LIVEDESC', notes: 'LIVENOTES', brief: 'LIVEBRIEF' }),
  card('ready', 'todo', { description: 'READYDESC', notes: 'READYNOTES', humanQA: [{ q: 'which?', a: 'READYANSWER' }] }),
  card('stuck', 'blocked', { description: 'STUCKDESC', notes: 'STUCKNOTES', humanQA: [{ q: 'why?', a: 'STUCKANSWER' }] }),
  card('waits', 'todo', { dependsOn: ['dep-open'], description: 'WAITDESC', notes: 'WAITNOTES' }),
  { ...card('dep-open', 'todo'), assignee: 'other' }
];

test('my-tasks: a blocked card and a card waiting on a dependency show their headline only', () => {
  const body = renderTaskView({ tasks: ledger, agentId: 'grook', isBoss: false, tasksPath: '/hive/tasks.json' });
  for (const id of ['live', 'ready', 'stuck', 'waits']) assert.match(body, new RegExp('^- `' + id + '`', 'm'), id + ' is listed');
  for (const kept of ['LIVEDESC', 'LIVEBRIEF', 'READYDESC', 'READYANSWER']) assert.match(body, new RegExp(kept), kept);
  for (const gone of ['LIVENOTES', 'READYNOTES', 'STUCKDESC', 'STUCKNOTES', 'STUCKANSWER', 'WAITDESC', 'WAITNOTES']) assert.doesNotMatch(body, new RegExp(gone), gone);
  assert.match(body, /^- `waits`.*waiting on `dep-open`/m, 'the headline still says what it waits on');
});

test('my-tasks: the header points at hive-card, not a jq select', () => {
  const body = renderTaskView({ tasks: ledger, agentId: 'grook', isBoss: false, tasksPath: '/hive/tasks.json' });
  assert.match(body, /`hive-card <id>`/);
  assert.doesNotMatch(body, JQ_CARD);
});

// ── start message, rule 5, PROTOCOL.md ───────────────────────────────────────

const base = {
  isGod: false, memoryPath: '/h/a/memory.md', archivePath: '/h/a/memory-archive.md', memoryChars: 100,
  myTasksPath: '/h/a/my-tasks.md', tasksPath: '/h/tasks.json', inboxDir: '/h/a/inbox', tasks: [], messages: []
};

test('the worker start message names hive-card for reading one card', () => {
  const text = startPromptText({ ...base, tasks: [{ id: 'c-1', title: 'Do it', status: 'todo' }] });
  assert.match(text, /`hive-card <id>`/);
  assert.doesNotMatch(text, JQ_CARD);
});

async function hiveIn(t, provider = 'claude') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-card-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  const w = await hive.ensureAgent({ id: 'grook', name: 'Grook', provider, cwd: home });
  const root = path.join(home, 'hive');
  const bin = path.join(root, 'bin', 'runtime', 'hive-card');
  const run = (...args) => spawnSync(bin, args, { encoding: 'utf8', env: { ...process.env, HIVE_ROOT: root } });
  const putTasks = (tasks) => fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }, null, 2), 'utf8');
  return { home, hive, w, root, bin, run, putTasks };
}

test('a worker\'s rule 5 and PROTOCOL.md name hive-card, not a jq select', async (t) => {
  const h = await hiveIn(t);
  const sys = h.w.args[h.w.args.indexOf('--append-system-prompt') + 1];
  assert.match(sys, /5\. Never read the whole .*tasks\.json/);
  assert.match(sys, /`hive-card <id>`/);
  assert.doesNotMatch(sys, JQ_CARD);
  const proto = fs.readFileSync(path.join(h.root, 'PROTOCOL.md'), 'utf8');
  assert.match(proto, /`hive-card <id>`/);
  assert.doesNotMatch(proto, JQ_CARD);
});

// ── hive-card ────────────────────────────────────────────────────────────────

const pad = (tag, n) => tag + ' ' + 'lorem ipsum '.repeat(Math.ceil(n / 12)).slice(0, n) + ' ' + tag.replace('HEAD', 'TAIL');
const bigCard = {
  id: 'big-1', title: 'Big card title', status: 'doing', assignee: 'grook', project: 'PokeCamp', priority: 'high',
  difficulty: 'hard', kind: 'code', dependsOn: ['dep-a'], related: ['rel-b'], needs: ['unity'],
  steps: [{ kind: 'tests', title: 'red tests' }, { kind: 'code', title: 'implement' }],
  description: pad('DESCHEAD', 1200),
  brief: pad('BRIEFHEAD', 10000),
  notes: pad('NOTESHEAD', 15000),
  result: 'RESULTTEXT',
  humanQA: Array.from({ length: 20 }, (_, i) => ({ q: i === 0 ? 'FIRSTQUESTION' : 'q' + i, a: i === 19 ? 'LASTANSWER' : 'a'.repeat(300) })),
  testsReady: { branch: 'grook/big-1', worktree: '/w/big-1', head: 'abc1234', uncovered: [] },
  difficultyHistory: Array.from({ length: 200 }, (_, i) => ({ at: '2026-12-01', from: 'normal', to: 'hard', why: 'DIFFHIST ' + i })),
  claimId: 'CLAIMXYZ',
  mergeReview: { verdict: 'MERGEREVIEWX', findings: ['x'.repeat(2000)] }
};

test('bootstrap writes an executable hive-card on the agents\' PATH dir', async (t) => {
  const h = await hiveIn(t);
  assert.ok(fs.existsSync(h.bin), 'bin/runtime/hive-card exists');
  assert.ok(fs.statSync(h.bin).mode & 0o111, 'hive-card is executable');
});

test('hive-card prints the working fields of a 30k card in a few KB', async (t) => {
  const h = await hiveIn(t);
  assert.ok(JSON.stringify(bigCard).length > 30000, 'fixture is a big card');
  h.putTasks([bigCard, { id: 'other', title: 'Other', status: 'todo' }]);
  const r = h.run('big-1');
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  assert.ok(out.length < 7000, 'compact view is ' + out.length + ' chars');
  for (const kept of ['big-1', 'Big card title', 'doing', 'PokeCamp', 'high', 'hard', 'dep-a', 'rel-b', 'unity', 'red tests', 'implement',
    'DESCHEAD', 'DESCTAIL', 'BRIEFTAIL', 'NOTESTAIL', 'RESULTTEXT', 'LASTANSWER', 'grook/big-1', 'abc1234']) {
    assert.ok(out.includes(kept), 'keeps ' + kept);
  }
  for (const gone of ['NOTESHEAD', 'BRIEFHEAD', 'FIRSTQUESTION', 'DIFFHIST', 'CLAIMXYZ', 'MERGEREVIEWX']) {
    assert.ok(!out.includes(gone), 'drops ' + gone);
  }
  assert.match(out, /--full/, 'says how to get the whole card');
  assert.ok(!out.includes('Other'), 'only the asked card');
});

test('hive-card --full prints the whole card as JSON', async (t) => {
  const h = await hiveIn(t);
  h.putTasks([bigCard]);
  const r = h.run('big-1', '--full');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), bigCard);
});

test('hive-card reads several ids in one call', async (t) => {
  const h = await hiveIn(t);
  h.putTasks([{ id: 'a-1', title: 'Alpha', status: 'todo' }, { id: 'b-2', title: 'Beta', status: 'blocked' }, { id: 'c-3', title: 'Gamma', status: 'todo' }]);
  const r = h.run('a-1', 'b-2');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Alpha/);
  assert.match(r.stdout, /Beta/);
  assert.doesNotMatch(r.stdout, /Gamma/);
});

test('hive-card: an unknown id exits 1, no id exits 2', async (t) => {
  const h = await hiveIn(t);
  h.putTasks([{ id: 'a-1', title: 'Alpha', status: 'todo' }]);
  const miss = h.run('nope-9');
  assert.equal(miss.status, 1);
  assert.match(miss.stderr, /nope-9/);
  assert.equal(h.run().status, 2);
});
