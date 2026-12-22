'use strict';

// Card 601 (Lime 12-20): a card that exists to fix a red or flaky test starts with a root cause design step, so a
// design flaw behind the test is fixed in the design. Deflake cards and the known-red fix card the gate files both
// get steps [root cause (design), fix (code)] and an explicit brief (the design review reads brief, not description).

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { cardSteps, isDesignStep, isTestsStep } = loadTs('src/shared/cardSteps.ts');

const FILE = 'test/done-archive-sweep-5368.test.cjs';
const TIP = 'a'.repeat(40);
const FAILING = ['test/goblin-slot-resolver.test.cjs: resolves a slot from run state'];

function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-root-cause-601-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  const ledger = path.join(home, 'hive', 'tasks.json');
  fs.writeFileSync(ledger, JSON.stringify({ tasks }));
  const hive = new HiveManager(() => home);
  hive.send = () => ({ ok: true });
  const all = () => JSON.parse(fs.readFileSync(ledger, 'utf8')).tasks;
  const card = (id) => all().find((c) => c.id === id);
  return { hive, home, all, card };
}

const pool = (extra = {}) => ({ id: 'p', title: 'fix x', status: 'doing', priority: 'high', assignment: 'pool', project: 'PokeCamp', kind: 'code', assignee: 'grookey', branch: 'w/h', dependsOn: [], ...extra });
const decline = (f, head = TIP, failing = FAILING) => f.hive.returnDeclinedToPool({ branch: 'w/h', reason: 'Camp suite found regressions', cardId: 'p', head, failing, redOnTarget: failing, repo: f.home, cause: 'camp-suite' }, 'grookey');
const again = (f) => { const file = path.join(f.home, 'hive', 'tasks.json'); const tasks = f.all().map((c) => (c.id === 'p' ? { ...c, status: 'doing', assignee: 'grookey' } : c)); fs.writeFileSync(file, JSON.stringify({ tasks })); };
const fixCards = (f) => f.all().filter((c) => c.id !== 'p' && c.status !== 'done');

function assertRootCauseSteps(c) {
  const steps = cardSteps(c);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].title, 'root cause');
  assert.equal(isDesignStep(steps[0]), true);
  assert.equal(isDesignStep(steps[1]), false);
  assert.equal(steps.some(isTestsStep), false, 'no tests step: leftover findings still go to fileFollowUp');
  const brief = String(c.brief ?? '');
  assert.match(brief, /cause class/i);
  assert.match(brief, /test-only \| product design \| environment/);
  assert.match(brief, /one (table )?row per failing test/i);
}

test('deflake card is filed with a root cause design step', (t) => {
  const f = floor(t, [{ id: 'task-merging', title: 'Some merge', status: 'doing', project: 'PokeCamp', priority: 'high', dependsOn: [] }]);
  f.hive.suiteFlakeSeen('task-merging', { file: FILE, test: 'concurrent takeover of a stale lock never loses a line' });
  const c = f.all().find((x) => x.title === `Deflake ${FILE}`);
  assert.ok(c);
  assertRootCauseSteps(c);
  assert.ok(String(c.brief).includes(FILE), 'the explicit brief names the file');
  assert.ok(c.description.includes('- concurrent takeover of a stale lock never loses a line ('));
});

test('open deflake card without steps is only extended', (t) => {
  const old = { id: 'deflake-old', title: `Deflake ${FILE}`, description: 'old brief\n- first test (2026-12-01, none)', status: 'todo', assignment: 'pool', project: 'PokeCamp', priority: 'high', dependsOn: [], tests: false };
  const f = floor(t, [old]);
  f.hive.suiteFlakeSeen('task-merging', { file: FILE, test: 'second test' });
  const c = f.card('deflake-old');
  assert.ok(c.description.includes('- second test ('));
  assert.equal(c.steps, undefined, 'no steps added to a card filed before this change');
  assert.equal(c.brief, undefined);
  assert.equal(f.all().length, 1);
});

test('known red decline files a fix card with the root cause step', (t) => {
  const f = floor(t, [pool()]);
  assert.equal(decline(f), true);
  const cards = fixCards(f);
  assert.equal(cards.length, 1);
  const c = cards[0];
  assert.equal(c.assignment, 'pool');
  assert.equal(c.status, 'todo');
  assert.equal(c.project, 'PokeCamp');
  assertRootCauseSteps(c);
  for (const name of FAILING) assert.ok(String(c.brief).includes(name), 'the brief names the failing test');
  assert.deepEqual(f.card('p').dependsOn, [c.id], 'the declined card waits on the fix card');
});

test('known red decline from declineToCard files the same card', (t) => {
  const f = floor(t, [pool()]);
  f.hive.declineToCard({ cause: 'camp-suite', branch: 'w/h', target: 'main', reason: 'Camp suite found regressions', cardId: 'p', head: TIP, failing: FAILING, redOnTarget: FAILING, repo: f.home }, 'grookey', '');
  const cards = fixCards(f);
  assert.equal(cards.length, 1);
  assertRootCauseSteps(cards[0]);
  assert.deepEqual(f.card('p').dependsOn, [cards[0].id]);
});

test('repeated known red decline reuses the open fix card', (t) => {
  const f = floor(t, [pool()]);
  decline(f, TIP);
  f.hive.patchTask('p', { status: 'doing' });
  decline(f, 'b'.repeat(40));
  f.hive.declineToCard({ cause: 'camp-suite', branch: 'w/h', target: 'main', reason: 'again', cardId: 'p', head: 'c'.repeat(40), failing: FAILING, redOnTarget: FAILING, repo: f.home }, 'grookey', '');
  const cards = fixCards(f);
  assert.equal(cards.length, 1, 'one fix card for the same failing tests');
  assert.deepEqual(f.card('p').dependsOn, [cards[0].id], 'dependsOn names it once');
});

test('declined card keeps its earlier dependsOn entries', (t) => {
  const f = floor(t, [pool({ dependsOn: ['task-earlier'] }), { id: 'task-earlier', title: 'e', status: 'todo', project: 'PokeCamp', dependsOn: [] }]);
  decline(f);
  const c = fixCards(f).find((x) => x.id !== 'task-earlier');
  assert.ok(c);
  assert.deepEqual(f.card('p').dependsOn, ['task-earlier', c.id]);
});

test('known red decline with no named tests files no card', (t) => {
  const f = floor(t, [pool()]);
  decline(f, TIP, []);
  assert.equal(fixCards(f).length, 0);
  assert.deepEqual(f.card('p').dependsOn, []);
  const { knownRedGuidance } = loadTs('src/main/harnessFfMerge.ts');
  assert.doesNotMatch(knownRedGuidance('tests failed', ['x']), /create \(or name\)/);
  assert.match(knownRedGuidance('tests failed', ['x'], ['x']), /Camp filed a card/);
});

test('guidance for a candidate-caused regression claims no fix card and sends the worker to its own change', () => {
  const { knownRedGuidance } = loadTs('src/main/harnessFfMerge.ts');
  const g = knownRedGuidance('tests failed', ['x'], []);
  assert.match(g, /Camp filed no fix card/);
  assert.match(g, /Fix your change/);
  assert.doesNotMatch(g, /Camp filed a card/);
});

test('a decline whose failures the target does not have files no fix card and the worker gets the card back', (t) => {
  const f = floor(t, [pool()]);
  f.hive.returnDeclinedToPool({ branch: 'w/h', reason: 'regressions', cardId: 'p', head: TIP, failing: FAILING, repo: f.home, cause: 'camp-suite' }, 'grookey');
  assert.equal(fixCards(f).length, 0, 'a regression of the branch is the branch owner\'s to fix');
  assert.deepEqual(f.card('p').dependsOn, []);
  assert.equal(f.card('p').preferredAssignee, 'grookey');
});

test('overlapping failing sets share one open fix card and the declined card depends on it once', (t) => {
  const f = floor(t, [pool()]);
  const A = 'test/a.test.cjs: one'; const B = 'test/b.test.cjs: two';
  decline(f, TIP, [A]);
  again(f);
  decline(f, 'd'.repeat(40), [A, B]);
  const cards = fixCards(f);
  assert.equal(cards.length, 1, 'one card for overlapping sets');
  assert.deepEqual([...cards[0].knownRedTests].sort(), [A, B]);
  assert.deepEqual(f.card('p').dependsOn, [cards[0].id]);
});

test('a done fix card is not reused for tests that are red again', (t) => {
  const f = floor(t, [pool()]);
  decline(f, TIP);
  const first = fixCards(f)[0];
  const file = path.join(f.home, 'hive', 'tasks.json'); fs.writeFileSync(file, JSON.stringify({ tasks: f.all().map((c) => (c.id === first.id ? { ...c, status: 'done' } : c)) }));
  again(f);
  decline(f, 'e'.repeat(40));
  const open = fixCards(f);
  assert.equal(open.length, 1);
  assert.notEqual(open[0].id, first.id);
  assert.ok(f.card('p').dependsOn.includes(open[0].id));
});

test('two fix cards filed in the same millisecond get different ids', (t) => {
  const f = floor(t, [pool()]);
  const real = Date.now; Date.now = () => 1_800_000_000_000; t.after(() => { Date.now = real; });
  decline(f, TIP, ['test/a.test.cjs: one']);
  again(f);
  decline(f, 'f'.repeat(40), ['test/z.test.cjs: other']);
  assert.equal(new Set(fixCards(f).map((c) => c.id)).size, 2);
});
