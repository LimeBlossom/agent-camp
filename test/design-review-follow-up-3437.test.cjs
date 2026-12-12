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
  assert.equal(f.assignee, 'god-1', 'the Boss routes it');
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

test('a second follow-up of the same card takes the next free id', async (t) => {
  const { hive, card } = await floor(t);
  const first = hive.followUpFromDesignReview(SOURCE, FINDINGS);
  const second = hive.followUpFromDesignReview(SOURCE, [FINDINGS[0]]);
  const third = hive.followUpFromDesignReview(SOURCE, [FINDINGS[1]]);
  assert.equal(first.cardId, `followup-${SOURCE}`);
  assert.equal(second.cardId, `followup-${SOURCE}-2`);
  assert.equal(third.cardId, `followup-${SOURCE}-3`);
  assert.equal(card(second.cardId).description.includes(`1. ${FINDINGS[0]}`), true);
  assert.match(String(card(SOURCE).notes), new RegExp(`follow-up ${second.cardId} \\(1 finding outside`));
  assert.equal(card(first.cardId).description.includes(FINDINGS[1]), true, 'the first card is untouched');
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
