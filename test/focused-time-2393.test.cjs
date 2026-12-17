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
  cards[0].models = [{ agent: W, provider: 'claude', model: 'claude-haiku-5-5', start: done, end: done, calls: 40 }, { agent: W, provider: 'claude', model: 'claude-haiku-5-5', start: done, end: done, calls: 2 }];
  cards[2].models = [{ agent: W, provider: 'claude', model: 'claude-opus-5-5', start: done, end: done, calls: 15 }];
  const md = focusTimeTable(cards, { sinceMs: since, tokens: [{ difficulty: 'easy', model: 'claude-haiku-5-5', tokens: 120_000 }] });
  const lines = md.split('\n');
  assert.equal(lines[0], '| Difficulty | Model | Focused time | Cards | Model calls | Tokens |');
  assert.deepEqual(lines.slice(2), [
    '| easy | claude-haiku-5-5 | 30m | 1 | 42 | 120000 |',
    '| easy | claude-sonnet-5-5 | 8m | 1 | - | - |',
    '| hard | claude-opus-5-5 | 50m | 1 | 15 | - |'
  ]);
  assert.equal(focusTimeTable(cards, { sinceMs: since }).split('\n')[0], '| Difficulty | Model | Focused time | Cards | Model calls |', 'no token source: no Tokens column of dashes');
  assert.equal(focusTimeTable([], { sinceMs: since }), 'No focused time recorded.');
});

test('tokens by difficulty and model come from cost-ledger samples on the card whose model run covers them', () => {
  const { focusTokens } = focused();
  const iso = (m) => new Date(at(m)).toISOString();
  const cards = [
    card('E', { difficulty: 'easy', models: [{ agent: W, provider: 'claude', model: 'claude-haiku-5-5', start: iso(0), end: iso(20) }] }),
    card('H', { difficulty: 'hard', models: [{ agent: W, provider: 'claude', model: 'claude-opus-5-5', start: iso(30), end: iso(30) }] })
  ];
  const s = (m, session, total, model, extra = {}) => ({ agent_id: W, session_id: session, ts: at(m), input: total, output: 0, cache_read: 0, cache_creation: 0, model, ...extra });
  const ledger = toText([
    s(-5, 'old', 900, 'claude-haiku-5-5'),
    s(5, 'a', 100, 'claude-haiku-5-5'),
    s(10, 'a', 250, 'claude-haiku-5-5'),
    s(25, 'gap', 999, 'claude-haiku-5-5'),
    s(35, 'b', 400, 'claude-opus-5-5'),
    s(40, 'b', 1000, 'claude-opus-5-5'),
    s(41, 'helper-1', 70, 'claude-haiku-5-5', { helper: true, card: 'H' }),
    { agent_id: 'other', session_id: 'x', ts: at(5), input: 5000, model: 'claude-haiku-5-5' }
  ]);
  const rows = focusTokens(cards, ledger, at(0));
  const get = (d, m) => rows.find((r) => r.difficulty === d && r.model === m)?.tokens;
  assert.equal(get('easy', 'claude-haiku-5-5'), 250, 'session growth in the easy run; the sample before the window, the gap and another agent stay out');
  assert.equal(get('hard', 'claude-opus-5-5'), 1000, 'an open run (end equals start) covers every later sample');
  assert.equal(get('hard', 'claude-haiku-5-5'), 70, 'a helper sample goes to the card it names');
  assert.equal(rows.length, 3);
});

test('a segment carries the clock span of its turns, and merging keeps the first start', () => {
  const { addFocusSegment } = focused();
  const seg = (ms, end) => ({ agent: W, model: 'claude-opus-5-5', difficulty: 'hard', step: 1, ms, end });
  let f = addFocusSegment(undefined, seg(3 * MIN, at(10)));
  assert.equal(f.segments[0].from, at(7));
  assert.equal(f.segments[0].to, at(10));
  f = addFocusSegment(f, seg(2 * MIN, at(30)));
  assert.equal(f.segments.length, 1);
  assert.equal(f.segments[0].from, at(7));
  assert.equal(f.segments[0].to, at(30));
  assert.equal(f.segments[0].ms, 5 * MIN);
  assert.equal('end' in f.segments[0], false);
});

test('tokens land on the step difficulty in force when they were spent, the same row as the time', () => {
  const { focusTokens, focusTimeTable } = focused();
  const cards = [card('S1', {
    difficulty: 'easy',
    models: [{ agent: W, provider: 'claude', model: 'claude-opus-5-5', start: new Date(at(0)).toISOString(), end: new Date(at(0)).toISOString() }],
    focus: { totalMs: 30 * MIN, segments: [
      { agent: W, model: 'claude-opus-5-5', difficulty: 'easy', step: 1, from: at(0), to: at(10), ms: 10 * MIN },
      { agent: W, model: 'claude-opus-5-5', difficulty: 'hard', step: 2, from: at(20), to: at(40), ms: 20 * MIN }
    ] }
  })];
  const ledger = toText([
    { agent_id: W, session_id: 's', ts: at(5), input: 100, model: 'claude-opus-5-5' },
    { agent_id: W, session_id: 's', ts: at(15), input: 130, model: 'claude-opus-5-5' },
    { agent_id: W, session_id: 's', ts: at(25), input: 1130, model: 'claude-opus-5-5' }
  ]);
  const rows = focusTokens(cards, ledger, at(-60));
  const get = (d) => rows.find((r) => r.difficulty === d && r.model === 'claude-opus-5-5')?.tokens;
  assert.equal(get('easy'), 130, 'inside step 1, and in the gap after it, the easy step is in force');
  assert.equal(get('hard'), 1000, 'inside step 2 the hard step is in force, though the card is easy');
  const md = focusTimeTable(cards, { sinceMs: at(-60), tokens: rows });
  assert.ok(md.includes('| hard | claude-opus-5-5 | 20m | 1 | - | 1000 |'), md);
  assert.ok(md.includes('| easy | claude-opus-5-5 | 10m | 1 | - | 130 |'), md);
});

test('the 7-day table counts only focus inside the window, also on an open card', () => {
  const { focusTimeTable } = focused();
  const DAY = 86_400_000;
  const since = at(0) - 7 * DAY;
  const old = at(0) - 20 * DAY;
  const cards = [
    card('O1', { createdAt: new Date(old).toISOString(), focus: { totalMs: 5 * 60 * MIN + 30 * MIN, segments: [
      { agent: W, model: 'claude-opus-5-5', difficulty: 'hard', from: old, to: old + 5 * 60 * MIN, ms: 5 * 60 * MIN },
      { agent: W, model: 'claude-opus-5-5', difficulty: 'hard', from: at(-30), to: at(0), ms: 30 * MIN }
    ] } }),
    card('O2', { createdAt: new Date(old).toISOString(), focus: { totalMs: 40 * MIN, segments: [
      { agent: W, model: 'claude-sonnet-5-5', difficulty: 'hard', from: since - 30 * MIN, to: since + 30 * MIN, ms: 40 * MIN }
    ] } }),
    card('O3', { createdAt: new Date(old).toISOString(), focus: { totalMs: 60 * MIN, segments: [{ agent: W, model: 'claude-haiku-5-5', difficulty: 'hard', ms: 60 * MIN }] } }),
    card('O4', { createdAt: new Date(at(-90)).toISOString(), focus: { totalMs: 15 * MIN, segments: [{ agent: W, model: 'claude-haiku-5-5', difficulty: 'hard', ms: 15 * MIN }] } })
  ];
  const md = focusTimeTable(cards, { sinceMs: since });
  assert.ok(md.includes('| hard | claude-opus-5-5 | 30m | 1 |'), 'focus from 20 days ago is left out: ' + md);
  assert.ok(md.includes('| hard | claude-sonnet-5-5 | 20m | 1 |'), 'a segment across the window edge counts its share inside: ' + md);
  assert.ok(md.includes('| hard | claude-haiku-5-5 | 15m | 1 |'), 'an untimed segment counts only when the open card began inside the window: ' + md);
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
  assert.deepEqual(a.focus.segments, [{ agent: W, model: 'claude-opus-5-5', effort: 'high', difficulty: 'hard', step: 1, ms: 13 * MIN, from: at(1), to: at(43) }], 'the segment spans its first turn start to its last turn end');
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

test('weekly engine ask carries the focused-time table, also on a week with no temporary workers', () => {
  const { engineLedgerAsk } = loadTs('src/main/engineLedger.ts');
  const focusMd = '| Difficulty | Model | Focused time | Cards | Model calls |\n|---|---|---|---|---|\n| easy | claude-haiku-5-5 | 30m | 1 | 42 |';
  const empty = engineLedgerAsk('', at(0), { focusMd });
  assert.equal(empty.action, 'result');
  assert.match(empty.questionMd, /No temporary workers ran this week/);
  assert.ok(empty.questionMd.includes('Focused time by difficulty and model') && empty.questionMd.includes('| easy | claude-haiku-5-5 | 30m |'), empty.questionMd);
  assert.equal(engineLedgerAsk('', at(0), { focusMd, openAskExists: true }).action, 'skip');
  assert.equal(engineLedgerAsk('', at(0), {}).questionMd.includes('Focused time'), false, 'no table given: no section');
});

test('the filed weekly engine-ledger card holds this week\'s focused time from the cards', async (t) => {
  const done = new Date(at(0)).toISOString();
  const hive = await hiveWith(t, [card('E1', { status: 'done', doneAt: done, difficulty: 'easy', focus: { totalMs: 30 * MIN, segments: [{ agent: W, model: 'claude-haiku-5-5', difficulty: 'easy', ms: 30 * MIN }] } })]);
  assert.equal(hive.fileEngineLedgerAsk('', at(1), { readings: {} }), 'result');
  const filed = hive.tasks().tasks.find((x) => String(x.id).startsWith('engine-ledger-'));
  const text = JSON.stringify(filed);
  assert.ok(text.includes('Focused time by difficulty and model') && text.includes('| easy | claude-haiku-5-5 | 30m | 1 |'), text);
});

test('the weekly engine-ledger card shows tokens by model beside focused time', async (t) => {
  const done = new Date(at(0)).toISOString();
  const hive = await hiveWith(t, [card('E1', {
    status: 'done', doneAt: done, difficulty: 'easy',
    models: [{ agent: W, provider: 'claude', model: 'claude-haiku-5-5', start: new Date(at(-40)).toISOString(), end: done }],
    focus: { totalMs: 30 * MIN, segments: [{ agent: W, model: 'claude-haiku-5-5', difficulty: 'easy', ms: 30 * MIN }] }
  })]);
  const home = hive.root();
  fs.writeFileSync(path.join(home, 'cost-ledger.jsonl'), toText([
    { agent_id: W, session_id: 's', ts: at(-30), input: 1000, output: 200, cache_read: 30000, cache_creation: 800, model: 'claude-haiku-5-5' }
  ]));
  assert.equal(hive.fileEngineLedgerAsk('', at(1), { readings: {} }), 'result');
  const text = JSON.stringify(hive.tasks().tasks.find((x) => String(x.id).startsWith('engine-ledger-')));
  assert.ok(text.includes('| Difficulty | Model | Focused time | Cards | Model calls | Tokens |'), text);
  assert.ok(text.includes('| easy | claude-haiku-5-5 | 30m | 1 | - | 32000 |'), text);
});
