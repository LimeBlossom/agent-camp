'use strict';

// Card priority "next": above high, set at Lime's request by Lime (kanban IPC), the Boss or a card proposal; never by a worker or the harness.

const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-next-priority-userdata-'));
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getPath: () => userData } } };
test.after(() => rmTree(userData));

const { TASK_PRIORITIES, priorityRank, priorityLevel, priorityDots, isNextPriority, inheritedPriority } = loadTs('src/shared/taskPriority.ts');
const { sortOpenCards } = loadTs('src/shared/openCards.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { writeProposal } = loadTs('src/main/cardProposals.ts');
const { DEFAULT_DROP_FOLDERS, processDropFolder } = loadTs('src/main/dropFolders.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const ONLY_LIME = /only at Lime's request/i;

test('next is the first level, ranked above high', () => {
  assert.equal(TASK_PRIORITIES[0], 'next');
  assert.ok(priorityRank('next') < priorityRank('high'));
  assert.ok(priorityRank('high') < priorityRank('medium'));
  assert.equal(priorityLevel(' Next '), 'next');
  assert.equal(isNextPriority(' NEXT '), true);
  assert.equal(isNextPriority('high'), false);
});

test('the 1-5 dot scale is unchanged and no number reads as next', () => {
  assert.equal(priorityDots('high'), 5);
  assert.equal(priorityDots('medium'), 3);
  assert.equal(priorityDots('low'), 1);
  assert.equal(priorityDots(4), 4);
  assert.equal(priorityDots(9), 5);
  assert.ok(priorityDots('next') > priorityDots('high'), 'next shows distinctly from high');
  for (const n of [0, 1, 2, 3, 4, 5, 6, 9, 100, -1]) assert.notEqual(priorityLevel(n), 'next', 'number ' + n);
});

test('sortOpenCards puts a next card before an older high one', () => {
  const high = { id: 'old-high', status: 'todo', priority: 'high', createdAt: '2026-01-01T00:00:00Z' };
  const next = { id: 'new-next', status: 'todo', priority: 'next', createdAt: '2026-12-01T00:00:00Z' };
  const medium = { id: 'old-medium', status: 'todo', priority: 'medium', createdAt: '2025-01-01T00:00:00Z' };
  const ledger = [high, medium, next];
  assert.deepEqual(sortOpenCards(ledger, ledger).map((c) => c.id), ['new-next', 'old-high', 'old-medium']);
});

test('inheritedPriority never passes next on', () => {
  assert.equal(inheritedPriority('next'), 'high');
  assert.equal(inheritedPriority('high'), 'high');
  assert.equal(inheritedPriority('low'), 'low');
  assert.equal(inheritedPriority(undefined), 'medium');
});

const NOW = '2026-12-11T12:00:00Z';
const card = { id: 'a', title: 'T', status: 'todo', assignee: 'w1', dependsOn: [], priority: 'high' };
const plan = (act, body, who) => planTaskMessage({ act, body, tasks: [card], now: NOW, ...who });

test('the Boss can create or patch a card to next', () => {
  const boss = { sender: 'god', isBoss: true };
  const created = plan('task-create', { title: 'X', project: 'PokeCamp', ...HARM, priority: 'next' }, boss);
  assert.equal(created.ok, true, created.reason);
  const patched = plan('task-patch', { id: 'a', priority: 'next' }, boss);
  assert.equal(patched.ok, true, patched.reason);
  assert.equal(patched.patch.priority, 'next');
});

test('a worker cannot patch a card to next, and is told who sets it', () => {
  assert.equal(plan('task-patch', { id: 'a', priority: ' Next ' }, { sender: 'w1', isBoss: false }).ok, false, 'case and padding do not get past it');
  const r = plan('task-patch', { id: 'a', priority: 'next' }, { sender: 'w1', isBoss: false });
  assert.equal(r.ok, false);
  assert.match(r.reason, ONLY_LIME);
});

test('the harness sender is refused too: it files cards, it never ranks them', () => {
  const r = plan('task-patch', { id: 'a', priority: 'next' }, { sender: 'harness', isBoss: true });
  assert.equal(r.ok, false);
  assert.match(r.reason, ONLY_LIME);
});

test('a card proposal can suggest next', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-next-proposal-'));
  try {
    const hiveRoot = path.join(dir, 'hive');
    fs.mkdirSync(hiveRoot, { recursive: true });
    const res = writeProposal(hiveRoot, { title: 'T', description: 'D', project: 'PokeCamp', ...HARM, when: 'now', priority: 'next' }, '/src');
    assert.equal(res.ok, true, res.error);
    assert.equal(JSON.parse(fs.readFileSync(res.path, 'utf8')).priority, 'next');
  } finally { rmTree(dir); }
});

test('a proposal file that says next reaches the Boss as suggested priority next', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-next-dropfolder-'));
  try {
    const hiveRoot = path.join(dir, 'hive');
    const folder = DEFAULT_DROP_FOLDERS.find((f) => f.dir === 'card-proposals');
    fs.mkdirSync(path.join(hiveRoot, 'card-proposals'), { recursive: true });
    fs.writeFileSync(path.join(hiveRoot, 'card-proposals', 'p.json'), JSON.stringify({ title: 'T', description: 'D', project: 'PokeCamp', ...HARM, when: 'now', priority: 'next' }));
    const sent = [];
    processDropFolder({ hiveRoot, folder, deliver: (m) => sent.push(m), isAgentKnown: () => true, now: 1_000_000, state: {} });
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /Suggested priority: next/);
  } finally { rmTree(dir); }
});

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-next-priority-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'src', title: 'Source card', assignee: 'w1', status: 'doing', project: 'PokeCamp', ...HARM, priority: 'next', dependsOn: [], createdAt: '2026-12-01T00:00:00Z' }]);
  const find = (id) => hive.tasks().tasks.find((x) => x.id === id);
  return { hive, find };
}

test('Lime and the Boss set next; a worker, the harness and an edit with no actor are refused', async (t) => {
  const { hive, find } = await floor(t);
  hive.writeTasks([{ id: 'c', title: 'C', assignee: 'w1', status: 'todo', project: 'PokeCamp', ...HARM, priority: 'high', dependsOn: [], createdAt: '2026-12-01T00:00:00Z' }]);
  assert.equal(hive.patchTask('c', { priority: 'next' }), false);
  assert.equal(find('c').priority, 'high');
  assert.equal(hive.patchTask('c', { priority: 'next' }, { actor: 'harness' }), false);
  assert.equal(hive.patchTask('c', { priority: 'next' }, { actor: 'w1' }), false);
  assert.equal(hive.patchTask('c', { priority: 'next' }, { actor: 'god-1' }), true);
  assert.equal(find('c').priority, 'next');
  assert.equal(hive.patchTask('c', { priority: 'high' }, { actor: 'god-1' }), true);
  assert.equal(hive.patchTask('c', { priority: 'next' }, { actor: 'lime' }), true);
  assert.equal(find('c').priority, 'next');
});

test('review leftovers and follow-up cards take no priority from the card they came from', async (t) => {
  const { hive, find } = await floor(t);
  const [leftover] = hive.fileReviewLeftovers(find('src'), [{ title: 'Fix the thing', scenario: 'input X gives Y today', ...HARM }]);
  assert.ok(find(leftover), 'the leftover exists');
  assert.equal(find(leftover).priority, 'low');
  const design = hive.followUpFromDesignReview('src', ['a finding']);
  assert.equal(design.ok, true, design.reason);
  assert.equal(find(design.cardId).priority, 'medium');
});
