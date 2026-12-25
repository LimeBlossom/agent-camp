'use strict';

// Lime 2026-12-22 (option C on card 586): while a focus is set, a card marked as blocking that
// project's merges is claimed before the project's own cards. The fixes for the WWR merge gate
// (605, 575, 585) sat unclaimed behind the WWR cards they were holding up.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { createCard, patchCard, floorSummary, getCampMcpTools } = loadTs('src/main/campTools.ts');

const NOW = '2026-12-22T19:40:00Z';
const card = (id, project, extra = {}) => ({
  id, title: id, status: 'todo', dependsOn: [], priority: 'medium', createdAt: NOW,
  project, assignment: 'pool', kind: 'code', ...extra
});
const marked = (id, extra = {}) => card(id, 'PokeCamp', { blocksMergesOf: 'WWR', ...extra });
const worker = { id: 'ada', dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: ['WWR', 'PokeCamp'] };
const claimed = (cards, focus = 'WWR') => planPoolClaim(cards, { workers: [worker], focus })?.cardId;

test('a card blocking the focus project\'s merges is claimed before a focus card', () => {
  const cards = [card('wwr', 'WWR', { priority: 'high', createdAt: '2026-12-01T10:00:00Z' }), marked('fix', { priority: 'low' })];
  assert.equal(claimed(cards), 'fix');
});

test('marked cards keep priority order among themselves', () => {
  assert.equal(claimed([card('wwr', 'WWR'), marked('low', { priority: 'low' }), marked('high', { priority: 'high' })]), 'high');
});

test('an unmarked PokeCamp high card still waits for focus cards, after the marked one', () => {
  const cards = [card('camp', 'PokeCamp', { priority: 'high' }), card('wwr', 'WWR', { priority: 'low' })];
  assert.equal(claimed(cards), 'wwr');
  assert.equal(claimed([...cards, marked('fix', { priority: 'low' })]), 'fix');
});

test('a mark for another project has no effect', () => {
  const cards = [card('wwr', 'WWR'), marked('other', { blocksMergesOf: 'PokeCamp', priority: 'high' })];
  assert.equal(claimed(cards), 'wwr');
});

test('with no focus the mark changes nothing', () => {
  const cards = [card('wwr', 'WWR', { priority: 'high' }), marked('fix', { priority: 'low' })];
  assert.equal(claimed(cards, null), 'wwr');
});

function hive(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-blocks-merges-'));
  t.after(() => rmTree(dir));
  const root = path.join(dir, 'hive');
  fs.mkdirSync(root, { recursive: true });
  const save = (cards) => fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: cards }));
  save([card('task-1', 'PokeCamp')]);
  return { root, out: path.join(dir, 'out'), save };
}
/** The body of the one message the tool wrote for the harness. */
const sent = (out) => {
  const files = fs.readdirSync(out);
  assert.equal(files.length, 1);
  const msg = JSON.parse(fs.readFileSync(path.join(out, files[0]), 'utf8'));
  fs.rmSync(path.join(out, files[0]));
  return msg.body;
};

test('patch_card sets and clears the mark, and refuses an unknown project name', (t) => {
  const { root, out } = hive(t);
  const patch = (blocksMergesOf) => patchCard({ hiveRoot: root, outboxDir: out, agentId: 'god', id: 'task-1', blocksMergesOf });
  const set = patch('WWR');
  assert.equal(set.ok, true, set.error);
  assert.equal(sent(out).blocksMergesOf, 'WWR');
  const cleared = patch(null);
  assert.equal(cleared.ok, true, cleared.error);
  assert.equal(sent(out).blocksMergesOf, null);
  const bad = patch('Nope');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Nope.*valid projects/);
});

test('create_card carries the mark, and refuses an unknown project name', (t) => {
  const { root, out } = hive(t);
  const make = (blocksMergesOf) => createCard({
    hiveRoot: root, outboxDir: out, title: 'Fix the gate', project: 'PokeCamp', assignment: 'pool', blocksMergesOf,
    harm: 'blocks-merge', harmEvidence: 'The WWR gate exited with no TRX on 2026-12-22, so nothing merged.'
  });
  const bad = make('Nope');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Nope.*valid projects/);
  const res = make('WWR');
  assert.equal(res.ok, true, res.error);
  assert.equal(sent(out).blocksMergesOf, 'WWR');
});

test('the card tools offer the field', () => {
  const tools = getCampMcpTools();
  for (const name of ['create_card', 'patch_card']) {
    assert.ok(tools.find((x) => x.name === name)?.inputSchema.properties.blocksMergesOf, name);
  }
});

test('the harness applies the mark from the Boss and refuses it from a worker', () => {
  const tasks = [card('task-1', 'PokeCamp', { assignment: 'manual', assignee: 'w1', status: 'doing' })];
  const plan = (sender, isBoss, blocksMergesOf) => planTaskMessage({
    act: 'task-patch', sender, isBoss, tasks, now: NOW, body: { id: 'task-1', blocksMergesOf }
  });
  const boss = plan('god', true, 'WWR');
  assert.equal(boss.ok, true, boss.reason);
  assert.equal(boss.patch.blocksMergesOf, 'WWR');
  assert.equal(plan('god', true, null).ok, true);
  const own = plan('w1', false, 'WWR');
  assert.equal(own.ok, false);
  assert.match(own.reason, /blocksMergesOf/);
});

test('a padded or blank mark in a raw Boss message is stored trimmed or not at all', () => {
  const tasks = [card('task-1', 'PokeCamp')];
  const plan = (act, body) => planTaskMessage({ act, sender: 'god', isBoss: true, tasks, now: NOW, body });
  const stored = (blocksMergesOf) => {
    const patched = plan('task-patch', { id: 'task-1', blocksMergesOf });
    const created = plan('task-create', { id: 'task-2', title: 'Fix the gate', project: 'PokeCamp', assignment: 'pool', blocksMergesOf,
      harm: 'blocks-merge', harmEvidence: 'The WWR gate exited with no TRX on 2026-12-22, so nothing merged.' });
    assert.equal(patched.ok, true, patched.reason);
    assert.equal(created.ok, true, created.reason);
    return [patched.patch.blocksMergesOf, created.card.blocksMergesOf];
  };
  assert.deepEqual(stored(' WWR\n'), ['WWR', 'WWR']);
  assert.deepEqual(stored('   '), [undefined, undefined]);
});

test('the floor summary shows the mark, even when todo cards are not listed', (t) => {
  const { root, save } = hive(t);
  const lineOf = (id) => floorSummary({ hiveRoot: root }).summary.split('\n').find((l) => l.includes(`[${id}]`));
  save([marked('task-fix'), card('task-plain', 'PokeCamp')]);
  assert.match(lineOf('task-fix'), /blocks WWR merges/);
  assert.doesNotMatch(lineOf('task-plain'), /blocks/);
  save([marked('task-fix'), ...Array.from({ length: 200 }, (_, i) => card(`task-${i}`, 'PokeCamp'))]);
  assert.match(lineOf('task-fix') ?? '', /blocks WWR merges/);
});
