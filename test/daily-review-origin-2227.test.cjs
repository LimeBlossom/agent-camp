'use strict';

/**
 * Card 2227: cards made from a daily-review proposal carry a typed origin that Camp derives (nobody types it),
 * a "Daily review" badge on the board and the phone, and a board filter with open / done / dropped counts.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { page, tick } = require('../test-support/phone-page-dom.cjs');

// The module is new with this card: load it tolerantly so each test reports its own failure before it exists.
const optional = (file) => { try { return loadTs(file); } catch { return {}; } };
const { DAILY_REVIEW_LABEL = 'Daily review', originFromSource, isCardOrigin, originOutcome, dailyReviewCounts, isDailyReview } = optional('src/shared/cardOrigin.ts');
const { CARD_PROPOSALS_DIR, writeProposal, drainProposals } = loadTs('src/main/cardProposals.ts');
const { readProposalOrigin, proposalCreateFields } = loadTs('src/main/proposalWhen.ts');
const { createCard } = loadTs('src/main/campTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { DEFAULT_TASKS_VIEW, FILTER_GROUPS, filterTasks, loadTasksView } = loadTs('src/shared/tasksFilter.ts');
const { phoneSnapshot } = loadTs('src/main/phone.ts');

const REVIEW_DIR = '/home/user/.local/state/daily-review/2026-12-06';
const REVIEW = { kind: 'daily-review', date: '2026-12-06' };
const NOW = '2026-12-09T12:00:00Z';
const read = (file) => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');

function tmpHive() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-origin-2227-'));
  const hiveRoot = path.join(dir, 'hive');
  fs.mkdirSync(hiveRoot, { recursive: true });
  const outboxDir = path.join(dir, 'outbox');
  fs.mkdirSync(outboxDir, { recursive: true });
  return { dir, hiveRoot, outboxDir };
}

const proposal = { title: 'Daily review 2026-12-06: em dash hook blocks only dashes the edit adds', description: 'Friction.', project: 'Rulings', when: 'now' };

// ---- 1. The proposal and its mail record the source; a card made from it inherits a typed origin ----

test('originFromSource reads a daily-review session dir as a dated daily-review origin', () => {
  assert.deepEqual(originFromSource(REVIEW_DIR), REVIEW);
  assert.deepEqual(originFromSource(REVIEW_DIR + '/'), REVIEW);
  assert.deepEqual(originFromSource('/media/user/Programming/GameDev/GravityTactics'), { kind: 'session', project: 'GravityTactics' });
  assert.equal(originFromSource('/home/x/.local/state/daily-review/not-a-date').kind, 'session', 'no date: not a daily review');
  assert.equal(originFromSource(''), undefined);
  assert.equal(originFromSource(undefined), undefined);
});

test('isCardOrigin accepts the two typed kinds and nothing hand-made', () => {
  assert.equal(isCardOrigin(REVIEW), true);
  assert.equal(isCardOrigin({ ...REVIEW, proposal: 'p.json' }), true);
  assert.equal(isCardOrigin({ kind: 'session', project: 'Vault' }), true);
  assert.equal(isCardOrigin({ kind: 'daily-review', date: '12-06' }), false);
  assert.equal(isCardOrigin({ kind: 'daily-review' }), false);
  assert.equal(isCardOrigin({ kind: 'review', date: '2026-12-06' }), false);
  assert.equal(isCardOrigin('daily-review'), false);
  assert.equal(isCardOrigin(null), false);
});

test('the proposal keeps its raw source and the Boss mail adds no origin text (the source line already shows it)', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const a = JSON.parse(fs.readFileSync(writeProposal(hiveRoot, proposal, REVIEW_DIR).path, 'utf8'));
    assert.equal(a.source, REVIEW_DIR);
    assert.equal('sourceLabel' in a, false, 'the label is derived when needed, not stored');
    const sent = [];
    drainProposals(hiveRoot, (m) => sent.push(m));
    assert.ok(sent[0].body.includes('From session in: ' + REVIEW_DIR), sent[0].body);
    assert.doesNotMatch(sent[0].body, /^Source:/m);
    assert.doesNotMatch(sent[0].body, /keeps its origin/, 'Camp links the card itself, so the mail does not teach it');
  } finally { rmTree(dir); }
});

test('readProposalOrigin derives the origin from the proposal file, drained or pending, and names the file', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const file = path.basename(writeProposal(hiveRoot, proposal, REVIEW_DIR).path);
    assert.deepEqual(readProposalOrigin(hiveRoot, file), { ...REVIEW, proposal: file });
    drainProposals(hiveRoot, () => {});
    assert.deepEqual(readProposalOrigin(hiveRoot, file), { ...REVIEW, proposal: file });
    assert.equal(readProposalOrigin(hiveRoot, 'missing.json'), undefined);
    assert.equal(readProposalOrigin(hiveRoot, '../tasks.json'), undefined);
  } finally { rmTree(dir); }
});

test('proposalCreateFields gives the origin and the timing; an old backlog file reads as backlog and shelves nothing', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const now = path.basename(writeProposal(hiveRoot, proposal, REVIEW_DIR).path);
    const later = 'old-backlog.json';
    fs.writeFileSync(path.join(hiveRoot, CARD_PROPOSALS_DIR, later), JSON.stringify({ ...proposal, title: 'Later', when: 'backlog', source: REVIEW_DIR, proposedAt: NOW }));
    const a = proposalCreateFields(hiveRoot, now);
    assert.equal(a.ok, true);
    assert.equal(a.when, 'now');
    assert.deepEqual(a.fields, { origin: { ...REVIEW, proposal: now } });
    const b = proposalCreateFields(hiveRoot, later);
    assert.equal(b.when, 'backlog');
    assert.equal('backloggedAt' in b.fields, false, 'only Lime shelves a card');
    const c = proposalCreateFields(hiveRoot, 'missing.json');
    assert.equal(c.ok, false);
    assert.match(c.error, /missing\.json/);
  } finally { rmTree(dir); }
});

test('create_card from a daily-review proposal carries the typed origin', () => {
  const { dir, hiveRoot, outboxDir } = tmpHive();
  try {
    const file = path.basename(writeProposal(hiveRoot, proposal, REVIEW_DIR).path);
    drainProposals(hiveRoot, () => {});
    const made = createCard({ hiveRoot, title: 'Em dash hook blocks only added dashes', project: 'Rulings', assignment: 'pool', kind: 'code', fromProposal: file, outboxDir });
    assert.equal(made.ok, true, made.error);
    assert.deepEqual(made.createPayload.body.origin, { ...REVIEW, proposal: file });
  } finally { rmTree(dir); }
});

test('both create paths (create_card and an outbox task-create) take their proposal fields from proposalCreateFields', () => {
  assert.match(read('src/main/campTools.ts'), /createCardProposalFields\(/);
  const pw = read('src/main/proposalWhen.ts');
  assert.match(pw.slice(pw.indexOf('export function createCardProposalFields(')), /proposalCreateFields\(/);
  const hive = read('src/main/hiveTaskMessages.ts');
  const at = hive.indexOf('export function withProposalShelving(');
  assert.ok(at >= 0);
  assert.match(hive.slice(at, hive.indexOf('\n  }\n', at)), /proposalCreateFields\(/);
});

test('the ledger keeps a valid origin on create, refuses a malformed one, and no patch (Boss or worker) sets it', () => {
  const create = (origin) => planTaskMessage({ act: 'task-create', sender: 'god', isBoss: true, tasks: [], now: NOW, body: { id: 'c1', title: 'T', project: 'Rulings', origin } });
  const ok = create({ ...REVIEW, proposal: 'p.json' });
  assert.equal(ok.ok, true, ok.reason);
  assert.deepEqual(ok.card.origin, { ...REVIEW, proposal: 'p.json' });
  const bad = create({ kind: 'daily-review', date: 'yesterday' });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /origin/);
  const card = { id: 'task-20261207124212-2219', title: 'Em dash', status: 'todo', dependsOn: [], createdAt: NOW };
  const patch = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: [card], now: NOW, body: { id: card.id, origin: REVIEW } });
  assert.ok(!(patch.ok && patch.patch && 'origin' in patch.patch), 'origin is derived at creation, never patched');
  const worker = planTaskMessage({ act: 'task-patch', sender: 'grookey-muh33iy6', isBoss: false, tasks: [{ ...card, assignee: 'grookey-muh33iy6' }], now: NOW, body: { id: card.id, origin: REVIEW } });
  assert.ok(!(worker.ok && worker.patch && 'origin' in worker.patch), 'a worker cannot stamp an origin');
});

test('patch_card and create_card tool text carry no origin wording (Lime 12-14: too niche for every session)', () => {
  const tools = read('src/main/campTools.ts');
  assert.doesNotMatch(tools, /origin: \{ type: 'object'/);
  assert.doesNotMatch(tools, /keeps the proposal's origin/);
});

test('the step 4 backfill stamps each listed card once, leaves others and existing origins alone', () => {
  const { DAILY_REVIEW_BACKFILL, backfillDailyReviewOrigins } = loadTs('src/shared/cardOrigin.ts');
  assert.equal(Object.keys(DAILY_REVIEW_BACKFILL).length, 10);
  assert.equal(DAILY_REVIEW_BACKFILL['task-20261207124212-2219'], '2026-12-06');
  const kept = { kind: 'session', project: 'X' };
  const ledger = [{ id: 'task-20261207124212-2219' }, { id: 'task-20261208125947-2402', origin: kept }, { id: 'plain' }];
  const { next, stamped } = backfillDailyReviewOrigins(ledger);
  assert.deepEqual(stamped, ['task-20261207124212-2219']);
  assert.deepEqual(next[0].origin, REVIEW);
  assert.equal(next[1].origin, kept);
  assert.equal('origin' in next[2], false);
  assert.deepEqual(backfillDailyReviewOrigins(next).stamped, [], 'idempotent');
  assert.match(read('src/main/mainServices.ts'), /migrateDailyReviewOrigins\(\)/, 'runs on startup');
});

// ---- 2. Camp links a create_card that repeats an open proposal, so the origin never rests on fromProposal ----

test('create_card with the title of an open proposal and no fromProposal still carries its origin', () => {
  const { dir, hiveRoot, outboxDir } = tmpHive();
  try {
    const file = path.basename(writeProposal(hiveRoot, proposal, REVIEW_DIR).path);
    drainProposals(hiveRoot, () => {});
    const made = createCard({ hiveRoot, title: proposal.title, project: 'Rulings', assignment: 'pool', kind: 'code', outboxDir });
    assert.equal(made.ok, true, made.error);
    assert.deepEqual(made.createPayload.body.origin, { ...REVIEW, proposal: file });
  } finally { rmTree(dir); }
});

test('the Daily review date prefix does not hide a proposal title from the match', () => {
  const { dir, hiveRoot, outboxDir } = tmpHive();
  try {
    const file = path.basename(writeProposal(hiveRoot, proposal, REVIEW_DIR).path);
    const made = createCard({ hiveRoot, title: 'em dash hook blocks only dashes the edit adds', project: 'Rulings', assignment: 'pool', kind: 'code', outboxDir });
    assert.equal(made.ok, true, made.error);
    assert.equal(made.createPayload.body.origin.proposal, file);
  } finally { rmTree(dir); }
});

test('a proposal a card already came from is not linked again', () => {
  const { dir, hiveRoot, outboxDir } = tmpHive();
  try {
    const file = path.basename(writeProposal(hiveRoot, proposal, REVIEW_DIR).path);
    fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'made', title: 'x', status: 'todo', dependsOn: [], createdAt: NOW, origin: { ...REVIEW, proposal: file } }] }));
    const made = createCard({ hiveRoot, title: proposal.title, project: 'Rulings', assignment: 'pool', kind: 'code', outboxDir });
    assert.equal(made.ok, true, made.error);
    assert.equal('origin' in made.createPayload.body, false);
  } finally { rmTree(dir); }
});

test('create_card repeating an old backlog proposal title is still refused (only Lime shelves)', () => {
  const { dir, hiveRoot, outboxDir } = tmpHive();
  try {
    fs.mkdirSync(path.join(hiveRoot, CARD_PROPOSALS_DIR), { recursive: true });
    fs.writeFileSync(path.join(hiveRoot, CARD_PROPOSALS_DIR, 'old.json'), JSON.stringify({ ...proposal, when: 'backlog', source: REVIEW_DIR, proposedAt: NOW }));
    const made = createCard({ hiveRoot, title: proposal.title, project: 'Rulings', assignment: 'pool', kind: 'code', outboxDir });
    assert.equal(made.ok, false);
    assert.match(made.error, /old\.json/);
  } finally { rmTree(dir); }
});

// ---- 3. Badge and filter ----

const tasks = [
  { id: 'r-open', title: 'Review open', status: 'todo', createdAt: NOW, origin: REVIEW },
  { id: 'r-done', title: 'Review shipped', status: 'done', merge: true, createdAt: NOW, origin: REVIEW },
  { id: 'r-drop', title: 'Review dropped', status: 'done', merge: false, createdAt: NOW, origin: REVIEW },
  { id: 'plain', title: 'Plain card', status: 'todo', createdAt: NOW },
  { id: 'sess', title: 'Session proposal', status: 'doing', createdAt: NOW, origin: { kind: 'session', project: 'Vault' } }
];

test('originOutcome splits done cards into shipped and dropped, and dailyReviewCounts counts only review cards', () => {
  assert.equal(originOutcome(tasks[0]), 'open');
  assert.equal(originOutcome(tasks[1]), 'done');
  assert.equal(originOutcome(tasks[2]), 'dropped');
  assert.equal(originOutcome({ status: 'blocked' }), 'open');
  assert.deepEqual(dailyReviewCounts(tasks), { open: 1, done: 1, dropped: 1 });
  assert.deepEqual(tasks.map(isDailyReview), [true, true, true, false, false]);
});

test('the Tasks filter has an origin group that lists only daily-review cards, done and dropped included', () => {
  assert.equal(DEFAULT_TASKS_VIEW.origin, null);
  assert.ok(FILTER_GROUPS.includes('origin'));
  assert.equal(DEFAULT_TASKS_VIEW.open.origin, false);
  const shown = filterTasks(tasks, { ...DEFAULT_TASKS_VIEW, origin: 'daily-review' }).map((t) => t.id);
  assert.deepEqual(shown, ['r-open', 'r-done', 'r-drop']);
  assert.equal(filterTasks(tasks, DEFAULT_TASKS_VIEW).length, tasks.length, 'off by default');
});

test('the board lists every review card its origin chip counts, done and dropped included', () => {
  const { kanbanColumns } = loadTs('src/shared/kanbanColumns.ts');
  const shelved = { id: 'r-shelf', title: 'Review shelved', status: 'todo', createdAt: NOW, origin: REVIEW, backloggedAt: NOW };
  const ledger = [...tasks, shelved].map((t) => ({ ...t, dependsOn: [] }));
  const columns = kanbanColumns(ledger).columns;
  const onBoard = columns.flatMap((c) => c.cards);
  const view = { ...DEFAULT_TASKS_VIEW, origin: 'daily-review' };
  const listed = columns.flatMap((c) => filterTasks(c.cards, view)).map((t) => t.id).sort();
  assert.deepEqual(listed, ['r-done', 'r-drop', 'r-open']);
  const counts = dailyReviewCounts(onBoard);
  assert.deepEqual(counts, { open: 1, done: 1, dropped: 1 });
  assert.equal(counts.open + counts.done + counts.dropped, listed.length, 'the chip counts what the board lists');
  assert.match(read('src/renderer/src/components/TasksKanban.tsx'), /dailyReviewCounts\(onBoard\)/,
    'the kanban counts the cards it lists, not the whole ledger');
});

test('a saved view keeps the origin filter and drops an unknown value', () => {
  const store = (v) => ({ getItem: () => JSON.stringify(v) });
  assert.equal(loadTasksView(store({ ...DEFAULT_TASKS_VIEW, origin: 'daily-review' })).origin, 'daily-review');
  assert.equal(loadTasksView(store({ ...DEFAULT_TASKS_VIEW, origin: 'bogus' })).origin, null);
});

const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

function withWindow(fn) {
  globalThis.window = { location: { search: '' }, localStorage: { getItem: () => null } };
  globalThis.React = React;
  try { return fn(loadTs('src/renderer/src/components/TasksKanban.tsx')); } finally { delete globalThis.window; delete globalThis.React; }
}

test('the board keeps origin from the ledger and the card tile shows a Daily review badge only on review cards', () => {
  withWindow(({ parseTasks, TaskCard }) => {
    const all = parseTasks({ tasks: tasks.map((t) => ({ ...t, dependsOn: [], priority: 'medium' })) });
    assert.deepEqual(all[0].origin, REVIEW);
    const tile = (t) => renderToStaticMarkup(React.createElement(TaskCard, { task: t, accent: '#fff', waiting: null, onOpen() {}, onDismiss() {} }));
    const html = tile(all[0]);
    assert.match(html, /data-origin="daily-review"/);
    assert.ok(html.replace(/<[^>]+>/g, ' ').includes(DAILY_REVIEW_LABEL));
    assert.doesNotMatch(tile(all[3]), /data-origin/);
    assert.doesNotMatch(tile(all[4]), /data-origin/, 'a session proposal is not a daily review');
  });
});

// ---- Phone ----

function boardFor(cards) {
  return phoneSnapshot({
    token: () => 't', state: () => ({ agents: [], restorableAgents: [] }), tasks: () => ({ tasks: cards }),
    patchTask: () => false, sendToGod: () => {}, enqueue: () => false, sdk: () => null
  }, 'build').board;
}

test('the phone board row carries the origin for a review card and nothing for others', () => {
  const rows = Object.fromEntries(boardFor(tasks.map((t) => ({ ...t, dependsOn: [] }))).map((r) => [r.id, r]));
  assert.deepEqual(rows['r-open'].origin, REVIEW);
  assert.equal('origin' in rows.plain, false);
});

test('the phone Tasks row draws the Daily review badge, and redraws when a card gains its origin', async () => {
  const row = (extra) => ({ id: 'r1', title: 'Review card', status: 'todo', assignee: '', project: 'Rulings', createdAt: NOW, startedAt: '', doneAt: '', updatedAt: '', priority: 'medium', ...extra });
  const state = (extra) => ({ live: true, agents: [], asks: [], board: [row(extra)], boardTotal: 1, taskOptions: { projects: [], assignees: [], priorities: { high: 0, medium: 1, low: 0 }, waiting: { lime: 0, card: 0, worker: 0, progress: 0 } } });
  const p = page([state({}), state({ origin: REVIEW })]);
  await tick(); await tick();
  p.tab('tasks');
  assert.equal(p.all('task').length, 1, 'the row is drawn');
  assert.equal(p.all('task-origin').length, 0);
  await p.poll();
  const badges = p.all('task-origin');
  assert.equal(badges.length, 1);
  assert.equal(badges[0].textContent, DAILY_REVIEW_LABEL);
});
