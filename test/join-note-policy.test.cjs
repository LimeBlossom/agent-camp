'use strict';

// One notes-append policy: text joins, a list keeps its entries, any other shape is left alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { joinNote } = loadTs('src/main/taskPatch.ts');

test('joinNote: empty becomes the line, text joins with a newline', () => {
  assert.equal(joinNote(undefined, 'a'), 'a');
  assert.equal(joinNote('', 'a'), 'a');
  assert.equal(joinNote('x', 'a'), 'x\na');
});

test('joinNote: a list of strings is kept and gains the line', () => {
  assert.deepEqual(joinNote(['x', 'y'], 'a'), ['x', 'y', 'a']);
});

test('joinNote: any other shape is refused so the caller keeps the prior value', () => {
  assert.equal(joinNote({ a: 1 }, 'a'), undefined);
  assert.equal(joinNote([1, 'x'], 'a'), undefined);
  assert.equal(joinNote(5, 'a'), undefined);
});

// Card low8lj: every hive.ts note writer that appends a line goes through joinNote, so list notes are kept.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rmTree = require('../test-support/rm-tree.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');

async function floor(t, card) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-joinnote-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'c1', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-10T00:00:00Z', ...card }]);
  return { hive, notes: () => hive.tasks().tasks.find((x) => x.id === 'c1').notes };
}
const LIST = ['first', 'second'];

test('settleTestsCheckpoint keeps list notes and appends the outcome', async (t) => {
  const f = await floor(t, { notes: LIST });
  f.hive.settleTestsCheckpoint('c1', 'checkpoint settled');
  assert.deepEqual(f.notes(), ['first', 'second', 'checkpoint settled']);
});

test('settleTestsCheckpoint on text notes is unchanged', async (t) => {
  const f = await floor(t, { notes: 'earlier' });
  f.hive.settleTestsCheckpoint('c1', 'checkpoint settled');
  assert.equal(f.notes(), 'earlier\ncheckpoint settled');
});

test('blockCardWithNote and recordJobResult keep list notes', async (t) => {
  const f = await floor(t, { notes: LIST });
  assert.equal(f.hive.blockCardWithNote('c1', 'waiting on a unity run'), true);
  assert.deepEqual(f.notes().slice(0, 2), LIST);
  assert.equal(f.notes().at(-1), 'waiting on a unity run');
  const entry = { id: 'job-1', kind: 'unity', ok: true, summary: 'unity finished', logPath: null, resultPath: '/tmp/r.json', durationSec: 1, at: '2026-12-10T00:00:00Z' };
  assert.equal(f.hive.recordJobResult({ agentId: 'w1', cardId: 'c1', entry, move: true }), 'moved');
  assert.deepEqual(f.notes().slice(0, 2), LIST);
  assert.match(f.notes().at(-1), /job-1 passed/);
  assert.ok(Array.isArray(f.notes()), 'still a list');
});

test('markCardMerged keeps list notes and rewrites the awaiting-merge entry', async (t) => {
  const f = await floor(t, { notes: ['first', 'awaiting boss merge'] });
  f.hive.markCardMerged('c1', 'abcdef0123456789', 'lime/local');
  assert.deepEqual(f.notes(), ['first', 'merged abcdef01 into lime/local']);
});

test('requeuePoolCard keeps list notes and appends the requeue line', async (t) => {
  const f = await floor(t, { notes: LIST, assignment: 'pool' });
  assert.equal(f.hive.requeuePoolCard('c1', 'requeued: worker not free'), true);
  assert.deepEqual(f.notes(), ['first', 'second', 'requeued: worker not free']);
});

test('recordSuiteDecline keeps list notes and appends the decline line; text notes unchanged', async (t) => {
  for (const [notes, expected] of [[LIST, ['first', 'second']], ['earlier', null]]) {
    const f = await floor(t, { notes });
    const ok = f.hive.recordSuiteDecline({ repo: '/r', branch: 'b', reason: 'red', cardId: 'c1', head: 'abcdef0123456789', failing: ['test/x.test.cjs: breaks'] }, 'w1');
    assert.equal(ok, true);
    if (expected) {
      assert.ok(Array.isArray(f.notes()), JSON.stringify(f.notes()));
      assert.deepEqual(f.notes().slice(0, 2), expected);
      assert.match(f.notes().at(-1), /^suite declined abcdef01: test\/x\.test\.cjs: breaks$/);
    } else {
      assert.equal(f.notes(), 'earlier\nsuite declined abcdef01: test/x.test.cjs: breaks');
    }
  }
});

// Card lopeho: taskPatch's escalation line and park-released note go through joinNote too.
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const NOWISO = '2026-12-10T12:00:00Z';
const wcard = (notes) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOWISO, ...(notes === undefined ? {} : { notes }) });
const escalate = (c) => planTaskMessage({ act: 'task-patch', sender: 'w1', isBoss: false, tasks: [c], now: NOWISO, body: { id: 'c1', escalate: { reason: 'a strong model is not enough' } } });

test('escalation: text joins, none starts, a list keeps its entries and gains the line, other shapes are untouched', () => {
  assert.match(escalate(wcard('earlier')).patch.notes, /^earlier\n.*a strong model is not enough/s);
  assert.match(escalate(wcard()).patch.notes, /a strong model is not enough/);
  const list = escalate(wcard(['first', 'second']));
  assert.equal(list.ok, true, list.reason);
  assert.ok(Array.isArray(list.patch.notes), JSON.stringify(list.patch.notes));
  assert.deepEqual(list.patch.notes.slice(0, 2), ['first', 'second']);
  assert.match(list.patch.notes.at(-1), /a strong model is not enough/);
  const obj = escalate(wcard({ by: 'someone' }));
  assert.equal(obj.ok, true, obj.reason);
  assert.ok(!('notes' in obj.patch) || JSON.stringify(obj.patch.notes) === JSON.stringify({ by: 'someone' }));
  assert.ok(obj.patch.escalation, 'the escalation itself is still recorded');
});

test('passed-date park release: list notes keep their entries, object notes are untouched, the park lifts', () => {
  const parkedCard = (notes) => ({ ...wcard(notes), workerWait: { kind: 'date', until: '2026-12-10T11:00:00.000Z' } });
  const lift = (c) => planTaskMessage({ act: 'task-patch', sender: 'w1', isBoss: false, tasks: [c], now: NOWISO, body: { id: 'c1', status: 'doing' } });
  const l = lift(parkedCard(['first', 'second']));
  assert.equal(l.ok, true, l.reason);
  assert.deepEqual(l.patch.notes.slice(0, 2), ['first', 'second']);
  assert.match(l.patch.notes.at(-1), /park released/);
  assert.equal(l.patch.workerWait, undefined);
  const o = lift(parkedCard({ by: 'someone' }));
  assert.equal(o.ok, true, o.reason);
  assert.ok(!('notes' in o.patch) || JSON.stringify(o.patch.notes) === JSON.stringify({ by: 'someone' }));
  const t = lift(parkedCard('earlier'));
  assert.match(t.patch.notes, /^earlier\npark released/);
});
