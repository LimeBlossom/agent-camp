'use strict';
// Card task-20261206183028-2111: a card fenced to ~/.claude (claude-config) always runs hard
// (Lime 2026-12-06, card 1871: "claude-config work should always be tagged as hard difficulty").
const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { isClaudeConfigFence, withClaudeConfigDifficulty } = loadTs('src/main/claudeConfigFence.ts');

const CFG = ['~/.claude/hooks/**'];
const RULING = /claude-config work should always be tagged as hard difficulty/;
const NOW = '2026-12-06T20:00:00Z';
const create = (body) => planTaskMessage({ act: 'task-create', body: { title: 'Hook tweak', project: 'PokeCamp', ...HARM, ...body }, sender: 'god', isBoss: true, tasks: [], now: NOW });
const patch = (card, body) => planTaskMessage({ act: 'task-patch', body: { id: 'a', ...body }, sender: 'god', isBoss: true, tasks: [{ id: 'a', title: 'T', status: 'todo', dependsOn: [], ...card }], now: NOW });

test('a ~/.claude fence is the claude-config fence; any other fence is not', () => {
  assert.equal(isClaudeConfigFence(CFG), true);
  assert.equal(isClaudeConfigFence(['src/**']), false);
  assert.equal(isClaudeConfigFence(undefined), false);
});

test('create: a claude-config fence with no difficulty, or easy or normal, stores hard', () => {
  assert.equal(create({ fence: CFG }).card.difficulty, 'hard');
  assert.equal(create({ fence: CFG, difficulty: 'easy' }).card.difficulty, 'hard');
  assert.equal(create({ fence: CFG, difficulty: 'normal' }).card.difficulty, 'hard');
  assert.equal(create({ fence: CFG, difficulty: 'hard' }).card.difficulty, 'hard');
});

test('create: a card without a claude-config fence keeps its difficulty', () => {
  assert.equal(create({ fence: ['src/**'], difficulty: 'normal' }).card.difficulty, 'normal');
  assert.equal(create({ fence: ['src/**'], difficulty: 'easy' }).card.difficulty, 'easy');
  assert.equal(create({}).card.difficulty, undefined);
});

test('patch: adding a claude-config fence raises the card to hard', () => {
  const r = patch({}, { fence: CFG });
  assert.equal(r.ok, true);
  assert.equal(r.patch.difficulty, 'hard');
});

test('patch: a stored low difficulty on a claude-config card is raised to hard on any patch', () => {
  const r = patch({ fence: CFG, difficulty: 'easy' }, { notesAppend: 'a note' });
  assert.equal(r.ok, true);
  assert.equal(r.patch.difficulty, 'hard');
});

test('patch: lowering a claude-config card is coerced to hard with a history entry, a reason quoting the ruling and a difficultyRaised note', () => {
  for (const d of ['easy', 'normal']) {
    const r = patch({ fence: CFG, difficulty: 'hard' }, { difficulty: d, difficultyReason: 'simpler' });
    assert.equal(r.ok, true, d);
    assert.equal(r.patch.difficulty, 'hard', d);
    assert.deepEqual(r.difficultyRaised, { from: d, to: 'hard' }, d);
  }
  const low = patch({ fence: CFG, difficulty: 'easy' }, { difficulty: 'normal' });
  assert.equal(low.patch.difficulty, 'hard');
  const h = low.patch.difficultyHistory.at(-1);
  assert.deepEqual([h.old, h.new, h.who, h.when], ['easy', 'hard', 'god', NOW]);
  assert.match(h.reason, RULING);
  const sameTime = patch({}, { fence: CFG, difficulty: 'easy' });
  assert.equal(sameTime.ok, true);
  assert.equal(sameTime.patch.difficulty, 'hard');
  assert.ok(sameTime.difficultyRaised);
});

test('patch: the auto-raise on a patch with no difficulty records history and clears the escalation', () => {
  const esc = { reason: 'stuck', by: 'x', at: NOW };
  const r = patch({ fence: CFG, difficulty: 'normal', escalation: esc }, { notesAppend: 'a note' });
  assert.equal(r.patch.difficulty, 'hard');
  assert.equal(r.patch.escalation, null);
  const h = r.patch.difficultyHistory.at(-1);
  assert.deepEqual([h.old, h.new], ['normal', 'hard']);
  assert.match(h.reason, RULING);
  assert.deepEqual(r.difficultyRaised, { from: 'normal', to: 'hard' });
});

test('patch: a card already hard gets no history entry, no escalation clearing and no note', () => {
  const esc = { reason: 'stuck', by: 'x', at: NOW };
  const r = patch({ fence: CFG, difficulty: 'hard', escalation: esc }, { notesAppend: 'n' });
  assert.equal(r.patch.difficultyHistory, undefined);
  assert.equal(r.patch.escalation, undefined);
  assert.equal(r.difficultyRaised, undefined);
});

test('patch: setting then clearing the fence on a claude-config card', () => {
  const set = patch({ difficulty: 'normal' }, { fence: CFG });
  assert.equal(set.patch.difficulty, 'hard');
  assert.equal(set.patch.difficultyHistory.at(-1).new, 'hard');
  const cleared = patch({ fence: CFG, difficulty: 'hard' }, { fence: [] });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.patch.difficulty, undefined);
  assert.equal(cleared.patch.difficultyHistory, undefined);
  const lowered = patch({ fence: CFG, difficulty: 'hard' }, { fence: ['src/**'], difficulty: 'easy' });
  assert.equal(lowered.patch.difficulty, 'easy');
});

test('create: coerced difficulty carries a history entry and a difficultyRaised note; hard or absent does not', () => {
  const r = create({ fence: CFG, difficulty: 'easy' });
  assert.deepEqual(r.difficultyRaised, { from: 'easy', to: 'hard' });
  const h = r.card.difficultyHistory.at(-1);
  assert.deepEqual([h.old, h.new, h.who, h.when], ['easy', 'hard', 'god', NOW]);
  assert.match(h.reason, RULING);
  const none = create({ fence: CFG });
  assert.equal(none.card.difficulty, 'hard');
  assert.deepEqual(none.difficultyRaised, { from: null, to: 'hard' });
  assert.equal(create({ fence: CFG, difficulty: 'hard' }).difficultyRaised, undefined);
});

test('patch: a claude-config card may be set hard, and a card without the fence still lowers', () => {
  assert.equal(patch({ fence: CFG, difficulty: 'easy' }, { difficulty: 'hard' }).ok, true);
  const plain = patch({ fence: ['src/**'], difficulty: 'hard' }, { difficulty: 'normal' });
  assert.equal(plain.ok, true);
  assert.equal(plain.patch.difficulty, 'normal');
});

test('ledger write: withClaudeConfigDifficulty raises a claude-config card and leaves others as they are', () => {
  const cfg = { id: 'a', fence: CFG, difficulty: 'easy' };
  assert.equal(withClaudeConfigDifficulty(cfg).difficulty, 'hard');
  assert.equal(withClaudeConfigDifficulty({ id: 'b', fence: CFG }).difficulty, 'hard');
  const plain = { id: 'c', fence: ['src/**'], difficulty: 'normal' };
  assert.equal(withClaudeConfigDifficulty(plain), plain);
  const esc = withClaudeConfigDifficulty({ id: 'e', fence: CFG, difficulty: 'normal', escalation: { reason: 'r' } }, 'harness', NOW);
  assert.equal(esc.escalation, null);
  const h = esc.difficultyHistory.at(-1);
  assert.deepEqual([h.old, h.new, h.who, h.when], ['normal', 'hard', 'harness', NOW]);
  const hard = { id: 'h', fence: CFG, difficulty: 'hard', escalation: { reason: 'r' } };
  assert.equal(withClaudeConfigDifficulty(hard, 'harness', NOW), hard);
});

test('patch: replacing a ~/.claude fence with a non-config fence lifts the hard rule', () => {
  const card = { fence: CFG, difficulty: 'hard' };
  assert.equal(patch(card, { fence: ['src/**'], difficulty: 'easy' }).ok, true);
  assert.equal(patch(card, { fence: ['src/**'] }).ok, true);
  assert.equal(patch(card, { difficulty: 'easy' }).patch.difficulty, 'hard');
  assert.equal(patch({ fence: ['src/**'] }, { fence: CFG, difficulty: 'easy' }).patch.difficulty, 'hard');
});

test('ledger write through HiveManager.writeTasks raises the card with history and clears its escalation', async (t) => {
  const { HiveManager } = loadTs('src/main/hive.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-cfg-hard-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  hive.writeTasks([{ id: 'c', title: 'Card', status: 'todo', dependsOn: [], createdAt: NOW, fence: CFG, difficulty: 'normal', escalation: { reason: 'r', by: 'x', at: NOW } }]);
  const c = hive.tasks().tasks.find((x) => x.id === 'c');
  assert.equal(c.difficulty, 'hard');
  assert.ok(!c.escalation);
  const h = c.difficultyHistory.at(-1);
  assert.deepEqual([h.old, h.new, h.who], ['normal', 'hard', 'harness']);
  assert.match(h.reason, RULING);
  hive.writeTasks(hive.tasks().tasks);
  assert.equal(hive.tasks().tasks.find((x) => x.id === 'c').difficultyHistory.length, 1);
});
