'use strict';

// Card 3437: the design review files findings outside a card's scope as one follow-up card for the
// Boss (hive.followUpFromDesignReview), so they leave the design loop without being lost.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const SOURCE = 'task-3424';
const FINDINGS = ['reassign A->B->A keeps the held done', 'ledger unreadable in the catch arm'];

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-design-follow-up-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: SOURCE, title: 'Held dones keyed by card', assignee: 'w1', status: 'doing', project: 'PokeCamp', priority: 'high', dependsOn: [], notes: 'earlier note' }]);
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  return { hive, card };
}

test('a design follow-up files a todo card for the Boss linked to the source, notes the source and informs the Boss once', async (t) => {
  const { hive, card } = await floor(t);
  const r = hive.followUpFromDesignReview(SOURCE, FINDINGS);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.cardId, `followup-${SOURCE}`);
  const f = card(r.cardId);
  assert.ok(f, 'the card exists');
  assert.equal(f.followUpOf, SOURCE);
  assert.equal(f.status, 'todo');
  assert.equal(f.assignee, undefined, 'not on the Boss (card 1326)');
  assert.equal(f.assignment, 'pool', 'the pool takes it');
  assert.equal(f.project, 'PokeCamp');
  assert.deepEqual(f.dependsOn, []);
  assert.match(f.title, /Held dones keyed by card/);
  assert.ok(f.description.includes(SOURCE));
  assert.ok(f.description.includes(`1. ${FINDINGS[0]}`));
  assert.ok(f.description.includes(`2. ${FINDINGS[1]}`));
  assert.match(String(card(SOURCE).notes), new RegExp(`follow-up ${r.cardId} \\(2 findings`));
  assert.equal(hive.inbox('god-1').length, 0, 'the Boss is not woken');
  const digest = hive.bossDigest();
  assert.equal(digest.length, 1, 'one digest line for the Boss');
  assert.ok(digest[0].includes(r.cardId));
  assert.equal(hive.inbox('w1').length, 0, 'the worker is not mailed');
});

test('a second design follow-up while the first is open extends it with only the new findings', async (t) => {
  const { hive, card } = await floor(t);
  const first = hive.followUpFromDesignReview(SOURCE, [FINDINGS[0]]);
  assert.equal(first.ok, true, first.reason);
  const second = hive.followUpFromDesignReview(SOURCE, FINDINGS);
  assert.equal(second.ok, true, second.reason);
  assert.equal(second.cardId, first.cardId, 'the open follow-up is extended, not replaced');
  assert.equal(hive.tasks().tasks.filter((x) => x.followUpOf === SOURCE).length, 1, 'one follow-up card');
  const f = card(first.cardId);
  assert.ok(f.description.includes(`1. ${FINDINGS[0]}`));
  assert.ok(f.description.includes(`2. ${FINDINGS[1]}`), 'the new finding is appended');
  assert.equal(f.description.split(FINDINGS[0]).length - 1, 1, 'a repeated finding is not added twice');
  assert.equal(hive.bossDigest().length, 2, 'the Boss hears once per round that adds findings');
});

test('a repeat of findings already on the open follow-up files nothing and mails nothing', async (t) => {
  const { hive, card } = await floor(t);
  const first = hive.followUpFromDesignReview(SOURCE, FINDINGS);
  assert.equal(first.ok, true, first.reason);
  const before = card(first.cardId).description;
  const again = hive.followUpFromDesignReview(SOURCE, [...FINDINGS]);
  assert.equal(again.ok, true, again.reason);
  assert.equal(again.cardId, first.cardId, 'the open follow-up id comes back, so the caller keeps it');
  assert.equal(card(first.cardId).description, before, 'the description is unchanged');
  assert.equal(hive.bossDigest().length, 1, 'no second Boss mail for nothing new');
});

test('a design follow-up after the open one is done files a new card with the next free id', async (t) => {
  const { hive, card } = await floor(t);
  const first = hive.followUpFromDesignReview(SOURCE, [FINDINGS[0]]);
  assert.equal(first.ok, true, first.reason);
  hive.patchTask(first.cardId, { status: 'done' });
  const later = hive.followUpFromDesignReview(SOURCE, [FINDINGS[1]]);
  assert.equal(later.ok, true, later.reason);
  assert.equal(later.cardId, `followup-${SOURCE}-2`);
  assert.equal(card(first.cardId).status, 'done', 'the done card is left alone');
  assert.equal(card(later.cardId).description.includes(FINDINGS[0]), false, 'the done card keeps its own findings only');
});

test('a follow-up for a card not in the ledger is refused and files nothing', async (t) => {
  const { hive } = await floor(t);
  const before = hive.tasks().tasks.length;
  const r = hive.followUpFromDesignReview('task-missing', FINDINGS);
  assert.equal(r.ok, false);
  assert.match(String(r.reason), /no card task-missing/);
  assert.equal(hive.tasks().tasks.length, before, 'no card filed');
  assert.equal(hive.inbox('god-1').length + hive.bossDigest().length, 0, 'no Boss mail');
});

test('a refused addTask returns the reason and neither notes the source nor mails the Boss', async (t) => {
  const { hive, card } = await floor(t);
  hive.addTask = () => false;
  const r = hive.followUpFromDesignReview(SOURCE, FINDINGS);
  assert.equal(r.ok, false);
  assert.match(String(r.reason), new RegExp(`could not add card followup-${SOURCE}`));
  assert.equal(card(SOURCE).notes, 'earlier note', 'no note on the source');
  assert.equal(hive.inbox('god-1').length + hive.bossDigest().length, 0, 'no Boss mail');
});
