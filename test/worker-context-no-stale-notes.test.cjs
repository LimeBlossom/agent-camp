'use strict';

/**
 * Card snip-20261208-162230: Worker context must not be padded with stale
 * card-note history (resolved FREEZE/unfreeze pairs, wrap-up parked lines,
 * old "Started on ..." lines) in handoff Open cards, my-tasks.md,
 * pending-work nudges, or start/claim prompts.
 *
 * Only what bears on the next action belongs there: title, status, a live
 * wait reason if blocked/waiting, and the brief (not the notes log).
 * Notes stay on the card in tasks.json for people and the Boss (and hive-card).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { pickCards, buildHandoff } = loadTs('src/main/handoff.ts');
const { renderTaskView } = loadTs('src/main/taskViews.ts');
const { todoNudgeText } = loadTs('src/main/todoNudge.ts');
const { startTaskOf, startPromptText } = loadTs('src/shared/dormantWake.ts');

const STALE_NOTES = [
  'Started on 2026-12-06 09:10 CST.',
  'Started on 2026-12-07 14:22 CST.',
  'FREEZE (Lime 12-07): waits on the restart-fix gate.',
  '2026-12-07 22:41 CST wrap-up parked: no live process',
  '12-08 02:05 CST Boss: unfrozen (Lime). Restart-fix gate removed from dependsOn.'
].join('\n');

const STALE_MARKERS = [
  'FREEZE (Lime 12-07)',
  'restart-fix gate',
  'wrap-up parked',
  'unfrozen (Lime)',
  'Started on 2026-12-06',
  'Started on 2026-12-07'
];

const card = (id, status, extra = {}) => ({
  id,
  title: `Title of ${id}`,
  status,
  assignee: 'charmander',
  dependsOn: [],
  notes: STALE_NOTES,
  ...extra
});

test('handoff Open cards listing omits stale notes and the brief on doing, todo and blocked cards while keeping the live actionable reason', () => {
  const nowMs = Date.parse('2026-12-08T16:22:00.000Z');
  const tasks = [
    card('c-doing', 'doing', { brief: 'Next step: wire the label helper and rerun EditMode.' }),
    card('c-todo', 'todo', { brief: 'Queued card brief should not pad handoff or leak notes.' }),
    card('c-answered', 'blocked', {
      updatedAt: '2026-12-08T16:20:05.000Z',
      humanQA: [{ q: 'Use H or P?', askedAt: '2026-12-08T15:00:00.000Z', a: 'Use H for holiday world.', answeredAt: '2026-12-08T16:20:00.000Z' }]
    }),
    card('c-dep', 'blocked', { dependsOn: ['other-open'] }),
    card('c-own', 'blocked'),
    card('c-lime', 'blocked', { humanQA: [{ q: 'Which palette?', askedAt: '2026-12-08T15:00:00.000Z' }] }),
    { id: 'other-open', title: 'Other open dep', status: 'todo', assignee: 'squirtle', dependsOn: [] }
  ];

  const picked = pickCards(tasks, 'charmander');
  for (const hc of picked.cards) {
    assert.equal('notes' in hc, false, `pickCards must not attach notes to ${hc.id}`);
  }

  const note = buildHandoff({
    agentName: 'Charmander',
    from: 'claude/claude-opus-5-5',
    to: 'antigravity/gemini-4-neon-medium',
    nowMs,
    digest: { messages: [], tools: [] },
    repos: [],
    ...picked
  });

  for (const marker of STALE_MARKERS) {
    assert.doesNotMatch(note, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `handoff must not leak "${marker}"`);
  }
  assert.doesNotMatch(note, /^\s+notes:/m, 'handoff Open cards must not render a notes: line');
  assert.match(note, /`c-doing` doing: Title of c-doing/);
  // The start prompt carries the current card's brief (startPromptText), so the handoff it embeds does not repeat it.
  assert.doesNotMatch(note, /brief:/);
  assert.match(note, /`c-todo` todo: Title of c-todo/);
  assert.match(note, /`c-answered` blocked: Title of c-answered\n  yours because: Lime answered your ask: Use H for holiday world\./);
  assert.match(note, /`c-own` blocked: Title of c-own\n  yours because: blocked with no open dependency, open ask or merge wait recorded/);
  assert.match(note, /2 blocked cards waiting on others, not shown\./);
});

test('buildHandoff ignores any notes field passed directly on HandoffCard', () => {
  const note = buildHandoff({
    agentName: 'Charmander',
    from: 'claude/claude-opus-5-5',
    nowMs: Date.parse('2026-12-08T16:22:00.000Z'),
    digest: { messages: [], tools: [] },
    repos: [],
    cards: [{ id: 'c-1', title: 'Direct fixture', status: 'todo', notes: STALE_NOTES }]
  });
  for (const marker of STALE_MARKERS) {
    assert.doesNotMatch(note, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.doesNotMatch(note, /^\s+notes:/m);
});

test('my-tasks.md omits stale notes log while keeping the doing card brief and live wait reasons', () => {
  const tasks = [
    card('c-doing', 'doing', {
      description: 'Active card description.',
      brief: 'Handoff brief: check node-label wiring.'
    }),
    card('c-todo', 'todo', {
      description: 'Queued card description.',
      brief: 'Ready brief: update scrap drop table.'
    }),
    card('c-dep', 'todo', {
      dependsOn: ['dep-open'],
      description: 'Waiting dep description.'
    }),
    card('c-lime', 'blocked', {
      humanQA: [{ q: 'Pick A or B?', askedAt: '2026-12-08T15:00:00.000Z' }]
    }),
    card('c-merge', 'blocked', {
      review: { requestedAt: '2026-12-08T15:30:00.000Z' }
    }),
    { id: 'dep-open', title: 'Open dependency', status: 'todo', assignee: 'squirtle', dependsOn: [] }
  ];

  const body = renderTaskView({
    tasks,
    agentId: 'charmander',
    isBoss: false,
    tasksPath: '/hive/tasks.json'
  });

  for (const marker of STALE_MARKERS) {
    assert.doesNotMatch(body, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `my-tasks.md must not leak "${marker}"`);
  }
  assert.doesNotMatch(body, /^\s+notes:/m, 'my-tasks.md must not render a notes: line');
  assert.match(body, /`c-doing` doing: Title of c-doing/);
  assert.match(body, /brief: Handoff brief: check node-label wiring\./);
  assert.match(body, /`c-todo` todo: Title of c-todo/);
  // A queued card's brief arrives in the start prompt when that card starts; listing it here pads every read.
  assert.doesNotMatch(body, /Ready brief/);
  assert.match(body, /^- `c-dep`.*waiting on `dep-open`/m, 'live dependency wait reason still shows');
  assert.match(body, /^- `c-lime` blocked.*waiting on lime/m, 'live human wait reason still shows');
  assert.match(body, /^- `c-merge` blocked.*waiting on review/m, 'live review wait reason still shows (card 858: no boss-review kind)');
});

test('pending-work nudge (todoNudgeText) omits stale notes', () => {
  const cards = [
    card('c-doing', 'doing', { brief: 'Keep going.' }),
    card('c-todo', 'todo')
  ];
  const text = todoNudgeText(cards, '/hive/agents/charmander/outbox');
  for (const marker of STALE_MARKERS) {
    assert.doesNotMatch(text, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.match(text, /- `c-doing` \(doing\): Title of c-doing/);
  assert.match(text, /- `c-todo` \(todo\): Title of c-todo/);
});

test('start/claim prompt (startTaskOf + startPromptText) omits stale notes while keeping description and brief', () => {
  const raw = [
    card('c-doing', 'doing', {
      description: 'First card description.',
      brief: 'First card brief.'
    }),
    card('c-todo', 'todo', {
      description: 'Second card description.',
      brief: 'Second card brief.'
    })
  ];
  const startTasks = raw.map(startTaskOf);
  for (const st of startTasks) {
    assert.equal('notes' in st, false, `startTaskOf must not pass notes on ${st.id}`);
  }
  const prompt = startPromptText({
    isGod: false,
    memoryPath: '/hive/agents/charmander/memory.md',
    archivePath: '/hive/agents/charmander/memory-archive.md',
    memoryChars: 500,
    myTasksPath: '/hive/agents/charmander/my-tasks.md',
    tasksPath: '/hive/tasks.json',
    inboxDir: '/hive/agents/charmander/inbox',
    tasks: startTasks,
    messages: []
  });

  for (const marker of STALE_MARKERS) {
    assert.doesNotMatch(prompt, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.match(prompt, /Card `c-doing` description:\nFirst card description\./);
  assert.match(prompt, /Card `c-doing` handoff brief:\nFirst card brief\./);
});
