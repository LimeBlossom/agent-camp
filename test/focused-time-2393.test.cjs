'use strict';
/**
 * Card 2393: focused clock time per card, split by model. Focused time is wall-clock time while
 * an agent is mid-turn (UserPromptSubmit to Stop) on the card its session was started on; idle
 * gaps between turns, stalls and quota holds are left out. Segments {agent, model, effort,
 * difficulty, step, ms} plus a total live on the card as "focus"; the log backfill marks its
 * result estimated.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const focused = () => loadTs('src/shared/focusedTime.ts');
const MIN = 60_000;
const T0 = Date.parse('2026-12-08T15:00:00.000Z');
const at = (m) => T0 + m * MIN;
const W = 'w1';

const pick = (m, card, chosen, extra = {}) => ({ ts: at(m), kind: 'model-pick', agentId: W, card, chosen, difficulty: 'hard', step: { number: 1, title: 'tests', kind: 'code', difficulty: 'hard' }, ...extra });
const spawn = (m, agentId = W) => ({ ts: at(m), kind: 'spawn', agentId });
const hook = (m, event, agentId = W) => ({ ts: at(m), kind: 'hook-event', agentId, event });
const toText = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const card = (id, over = {}) => ({ id, title: id, status: 'doing', assignee: W, difficulty: 'hard', dependsOn: [], createdAt: '2026-12-08T00:00:00Z', ...over });

test('a turn is timed from its UserPromptSubmit to its Stop', () => {
  const { TurnTracker } = focused();
  const tr = new TurnTracker();
  assert.equal(tr.feed(pick(0, 'A', 'claude/claude-opus-5-5')), null);
  assert.equal(tr.feed(spawn(0)), null);
  assert.equal(tr.feed(hook(1, 'UserPromptSubmit')), null);
  assert.equal(tr.feed(hook(3, 'PreToolUse')), null);
  const turn = tr.feed(hook(11, 'Stop'));
  assert.equal(turn.agentId, W);
  assert.equal(turn.end - turn.start, 10 * MIN);
  assert.equal(turn.pick.card, 'A');
  assert.equal(turn.pick.model, 'claude-opus-5-5', 'the provider prefix is dropped from the pick');
  assert.equal(turn.pick.difficulty, 'hard');
  assert.equal(turn.pick.step, 1);
});

test('idle gaps between turns are not counted', () => {
  const { backfillFocus } = focused();
  const rows = [
    pick(0, 'A', 'claude/claude-opus-5-5'), spawn(0),
    hook(0, 'UserPromptSubmit'), hook(10, 'Stop'),
    // 30 idle minutes waiting on a Boss reply
    hook(40, 'UserPromptSubmit'), hook(45, 'Stop')
  ];
  const focus = backfillFocus(toText(rows), [card('A')], at(60));
  assert.equal(focus.A.totalMs, 15 * MIN);
  assert.equal(focus.A.estimated, true, 'a log backfill is an estimate');
});

test('a second UserPromptSubmit mid-turn does not restart the clock', () => {
  const { backfillFocus } = focused();
  const rows = [pick(0, 'A', 'claude/claude-opus-5-5'), spawn(0), hook(0, 'UserPromptSubmit'), hook(5, 'UserPromptSubmit'), hook(12, 'Stop')];
  assert.equal(backfillFocus(toText(rows), [card('A')], at(60)).A.totalMs, 12 * MIN);
});

test('a turn cut off by a stall or a new session ends at its last activity', () => {
  const { backfillFocus } = focused();
  const rows = [
    pick(0, 'A', 'claude/claude-opus-5-5'), spawn(0),
    hook(0, 'UserPromptSubmit'), hook(4, 'PostToolUse'),
    { ts: at(30), kind: 'stall-ladder', agentId: W },
    pick(31, 'A', 'claude/claude-opus-5-5'), spawn(31),
    hook(32, 'UserPromptSubmit'), hook(35, 'PreToolUse'),
    spawn(90) // the session was replaced without a Stop
  ];
  assert.equal(backfillFocus(toText(rows), [card('A')], at(120)).A.totalMs, 4 * MIN + 3 * MIN);
});

test('a model switch mid-card opens a new segment', () => {
  const { backfillFocus } = focused();
  const rows = [
    pick(0, 'A', 'claude/claude-sonnet-5-5'), spawn(0), hook(0, 'UserPromptSubmit'), hook(4, 'Stop'),
    pick(10, 'A', 'claude/claude-opus-5-5', { effort: 'high' }), spawn(10), hook(10, 'UserPromptSubmit'), hook(16, 'Stop')
  ];
  const f = backfillFocus(toText(rows), [card('A')], at(60)).A;
  assert.equal(f.segments.length, 2);
  assert.deepEqual(f.segments.map((s) => [s.model, s.ms]), [['claude-sonnet-5-5', 4 * MIN], ['claude-opus-5-5', 6 * MIN]]);
  assert.equal(f.segments[1].effort, 'high');
  assert.equal(f.segments[0].agent, W);
  assert.equal(f.totalMs, 10 * MIN);
});

test('two cards on one agent split by the card each session was started on', () => {
  const { backfillFocus } = focused();
  const rows = [
    pick(0, 'A', 'claude/claude-opus-5-5'), spawn(0), hook(0, 'UserPromptSubmit'), hook(10, 'Stop'),
    pick(20, 'B', 'claude/claude-haiku-5-5', { difficulty: 'easy', step: { number: 2, difficulty: 'easy' } }), spawn(20), hook(20, 'UserPromptSubmit'), hook(25, 'Stop')
  ];
  const f = backfillFocus(toText(rows), [card('A'), card('B', { difficulty: 'easy' })], at(60));
  assert.equal(f.A.totalMs, 10 * MIN);
  assert.equal(f.B.totalMs, 5 * MIN);
  assert.equal(f.B.segments[0].difficulty, 'easy');
  assert.equal(f.B.segments[0].step, 2);
});

test('a session started with no pick (mail only) is not charged to the last picked card', () => {
  const { backfillFocus } = focused();
  const rows = [
    pick(0, 'A', 'claude/claude-opus-5-5'), spawn(0), hook(0, 'UserPromptSubmit'), hook(10, 'Stop'),
    spawn(20), hook(20, 'UserPromptSubmit'), hook(50, 'Stop')
  ];
  assert.equal(backfillFocus(toText(rows), [card('A')], at(60)).A.totalMs, 10 * MIN);
});

test('another agent\'s turns never land on this agent\'s card', () => {
  const { backfillFocus } = focused();
  const rows = [pick(0, 'A', 'claude/claude-opus-5-5'), spawn(0), hook(0, 'UserPromptSubmit'), hook(1, 'UserPromptSubmit', 'god-1'), hook(5, 'Stop'), hook(40, 'Stop', 'god-1')];
  assert.equal(backfillFocus(toText(rows), [card('A')], at(60)).A.totalMs, 5 * MIN);
});

test('the backfill covers open and recently closed cards only, and skips malformed lines', () => {
  const { backfillFocus, RECENT_CLOSED_MS } = focused();
  const now = at(60);
  const rows = [
    pick(0, 'OLD', 'claude/claude-opus-5-5'), spawn(0), hook(0, 'UserPromptSubmit'), hook(5, 'Stop'),
    pick(10, 'NEW', 'claude/claude-opus-5-5'), spawn(10), hook(10, 'UserPromptSubmit'), hook(15, 'Stop')
  ];
  const tasks = [
    card('OLD', { status: 'done', doneAt: new Date(now - RECENT_CLOSED_MS - MIN).toISOString() }),
    card('NEW', { status: 'done', doneAt: new Date(now - MIN).toISOString() })
  ];
  const f = backfillFocus('not json\n' + toText(rows), tasks, now);
  assert.equal(f.OLD, undefined);
  assert.equal(f.NEW.totalMs, 5 * MIN);
});

test('adding a segment merges with the last one of the same kind and keeps the total', () => {
  const { addFocusSegment } = focused();
  const seg = (model, ms, step = 1) => ({ agent: W, model, effort: 'high', difficulty: 'hard', step, ms });
  let f = addFocusSegment(undefined, seg('claude-opus-5-5', 3 * MIN));
  f = addFocusSegment(f, seg('claude-opus-5-5', 2 * MIN));
  assert.equal(f.segments.length, 1);
  f = addFocusSegment(f, seg('claude-opus-5-5', 2 * MIN, 2));
  f = addFocusSegment(f, seg('claude-sonnet-5-5', MIN, 2));
  f = addFocusSegment(f, seg('claude-opus-5-5', MIN, 2));
  assert.equal(f.segments.length, 4, 'a new step or a returning model opens a segment');
  assert.equal(f.totalMs, 9 * MIN);
  assert.deepEqual(addFocusSegment(f, seg('claude-opus-5-5', 0)), f, 'an empty turn adds nothing');
  assert.equal(f.estimated, undefined);
});

test('labels: the total, an estimate marker, and a per-model breakdown for hover', () => {
  const { formatFocusMs, focusLabel, focusByModel, focusTitle } = focused();
  assert.equal(formatFocusMs(20_000), '<1m');
  assert.equal(formatFocusMs(42 * MIN), '42m');
  assert.equal(formatFocusMs(65 * MIN), '1h 05m');
  const f = { totalMs: 65 * MIN, segments: [
    { agent: W, model: 'claude-sonnet-5-5', ms: 25 * MIN },
    { agent: W, model: 'claude-opus-5-5', ms: 30 * MIN },
    { agent: W, model: 'claude-sonnet-5-5', ms: 10 * MIN }
  ] };
  assert.equal(focusLabel(f), '1h 05m');
  assert.equal(focusLabel({ ...f, estimated: true }), '~1h 05m');
  assert.equal(focusLabel(undefined), '');
  assert.deepEqual(focusByModel(f), [{ model: 'claude-sonnet-5-5', ms: 35 * MIN }, { model: 'claude-opus-5-5', ms: 30 * MIN }]);
  assert.equal(focusTitle(f), 'claude-sonnet-5-5: 35m\nclaude-opus-5-5: 30m');
});

test('weekly table: per difficulty, focused time and tokens by model side by side', () => {
  const { focusTimeTable } = focused();
  const since = at(0) - 7 * 86_400_000;
  const done = new Date(at(0)).toISOString();
  const cards = [
    card('E1', { status: 'done', doneAt: done, difficulty: 'easy', focus: { totalMs: 30 * MIN, segments: [{ agent: W, model: 'claude-haiku-5-5', difficulty: 'easy', ms: 30 * MIN }] } }),
    card('E2', { status: 'done', doneAt: done, difficulty: 'easy', focus: { totalMs: 8 * MIN, segments: [{ agent: W, model: 'claude-sonnet-5-5', difficulty: 'easy', ms: 8 * MIN }] } }),
    card('H1', { status: 'done', doneAt: done, focus: { totalMs: 50 * MIN, segments: [{ agent: W, model: 'claude-opus-5-5', difficulty: 'hard', ms: 50 * MIN }] } }),
    card('STALE', { status: 'done', doneAt: new Date(since - MIN).toISOString(), focus: { totalMs: 99 * MIN, segments: [{ agent: W, model: 'claude-opus-5-5', difficulty: 'hard', ms: 99 * MIN }] } })
  ];
  const md = focusTimeTable(cards, { sinceMs: since, tokens: [{ difficulty: 'easy', model: 'claude-haiku-5-5', tokens: 120_000 }] });
  const lines = md.split('\n');
  assert.equal(lines[0], '| Difficulty | Model | Focused time | Cards | Tokens |');
  assert.deepEqual(lines.slice(2), [
    '| easy | claude-haiku-5-5 | 30m | 1 | 120000 |',
    '| easy | claude-sonnet-5-5 | 8m | 1 | - |',
    '| hard | claude-opus-5-5 | 50m | 1 | - |'
  ]);
  assert.equal(focusTimeTable([], { sinceMs: since }), 'No focused time recorded.');
});

async function hiveWith(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-2393-'));
  t.after(() => rmTree(home));
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: W, name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(tasks);
  return hive;
}
const cardOf = (hive, id) => hive.tasks().tasks.find((x) => x.id === id);

test('a live PTY turn lands on the session card with the session\'s model, not on another doing card', async (t) => {
  const hive = await hiveWith(t, [
    card('A', { steps: [{ title: 'tests', kind: 'code', difficulty: 'hard' }], currentStep: 1 }),
    card('B', { difficulty: 'easy' })
  ]);
  hive.openPtyModelRun({ agentId: W, sessionId: 's1', model: 'claude-opus-5-5', effort: 'high', start: new Date(at(0)).toISOString() });
  hive['sessionCardIds'].set(W, 'A');
  hive.recordFocusedTurn({ agentId: W, sessionId: 's1', start: at(1), end: at(11) });
  hive.recordFocusedTurn({ agentId: W, sessionId: 's1', start: at(40), end: at(43) });
  const a = cardOf(hive, 'A');
  assert.equal(a.focus.totalMs, 13 * MIN);
  assert.deepEqual(a.focus.segments, [{ agent: W, model: 'claude-opus-5-5', effort: 'high', difficulty: 'hard', step: 1, ms: 13 * MIN }]);
  assert.equal(a.focus.estimated, undefined, 'live time is measured, not estimated');
  assert.equal(cardOf(hive, 'B').focus, undefined);
});

test('a live turn with no session card or open run is not charged anywhere', async (t) => {
  const hive = await hiveWith(t, [card('A')]);
  hive.recordFocusedTurn({ agentId: W, sessionId: 'nope', start: at(0), end: at(5) });
  assert.equal(cardOf(hive, 'A').focus, undefined);
});

test('an SDK wake run counts its whole run as focused time', async (t) => {
  const hive = await hiveWith(t, [card('A')]);
  hive.recordCardModelRun({ agentId: W, models: ['claude-haiku-5-5'], effort: 'low', start: new Date(at(0)).toISOString(), end: new Date(at(7)).toISOString() });
  const a = cardOf(hive, 'A');
  assert.equal(a.focus.totalMs, 7 * MIN);
  assert.equal(a.focus.segments[0].model, 'claude-haiku-5-5');
  assert.equal(a.focus.segments[0].effort, 'low');
});

test('the hive backfill fills cards with no focus and never overwrites measured time', async (t) => {
  const measured = { totalMs: MIN, segments: [{ agent: W, model: 'claude-opus-5-5', ms: MIN }] };
  const hive = await hiveWith(t, [card('A'), card('B', { focus: measured })]);
  const rows = [
    pick(0, 'A', 'claude/claude-opus-5-5'), spawn(0), hook(0, 'UserPromptSubmit'), hook(10, 'Stop'),
    pick(20, 'B', 'claude/claude-opus-5-5'), spawn(20), hook(20, 'UserPromptSubmit'), hook(30, 'Stop')
  ];
  hive.backfillFocusFromLog(toText(rows), at(60));
  assert.equal(cardOf(hive, 'A').focus.totalMs, 10 * MIN);
  assert.equal(cardOf(hive, 'A').focus.estimated, true);
  assert.deepEqual(cardOf(hive, 'B').focus, measured);
});

test('the phone card detail shows the focused total and per-model breakdown', () => {
  const { taskDetail } = loadTs('src/main/phone.ts');
  const focus = { totalMs: 65 * MIN, segments: [{ agent: W, model: 'claude-opus-5-5', ms: 40 * MIN }, { agent: W, model: 'claude-sonnet-5-5', ms: 25 * MIN }] };
  const tasks = { tasks: [card('A', { focus })] };
  const r = taskDetail({ tasks: () => tasks, projects: () => [] }, 'A');
  assert.equal(r.ok, true);
  assert.equal(r.task.focus, '1h 05m');
  assert.equal(r.task.focusByModel, 'claude-opus-5-5: 40m\nclaude-sonnet-5-5: 25m');
  const page = fs.readFileSync(path.join(__dirname, '..', 'src/main/phonePage.ts'), 'utf8');
  assert.match(page, /t\.focus\b/, 'the phone page renders the focused total');
});

test('the desktop card shows the focused total with the per-model breakdown on hover', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/TasksKanban.tsx'), 'utf8');
  assert.match(src, /data-testid="card-focus"/);
  assert.match(src, /focusTitle\(task\.focus\)/);
  assert.match(src, /focusLabel\(task\.focus\)/);
});
