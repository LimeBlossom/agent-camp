'use strict';
// Card task-20261206-review-ids-in-merge-mail: merge-review finding ids reach the card, the auto-merged mail and
// my-tasks.md before the Boss closes, so a close refusal never names an id the Boss has not been shown.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { owedFindings, owedFindingsOf, withOwedFindings, owedVerdictIds, verdictsOwedLine, ownedFindingLines, findingIdsForCard, owedVerdictFindings, judgedFindingIds } = loadTs('src/main/reviewVerdicts.ts');
const { renderTaskView } = loadTs('src/main/taskViews.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-06T14:00:00.000Z';
const SHA = 'db47eaf72aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const scorecard = [
  { id: 'db47eaf72#1', head: SHA, repo: '/r', text: 'src/main/hive.ts:4606 the reopen patch falls through' },
  { id: 'db47eaf72#2', head: SHA, repo: '/r', text: 'a finding with no location' },
  { id: 'ffff00000#1', head: 'ffff000001111', repo: '/r', text: 'another commit' }
];
const card = (id, extra = {}) => ({ id, title: id, status: 'todo', priority: 'medium', dependsOn: [], createdAt: NOW, assignee: 'worker-1', project: 'PokeCamp', ...extra });

test('a finding keeps its id and takes file:line from its text when the text names one', () => {
  const out = owedFindings(scorecard.slice(0, 2));
  assert.deepEqual(out[0], { id: 'db47eaf72#1', file: 'src/main/hive.ts', line: 4606, text: scorecard[0].text });
  assert.deepEqual(out[1], { id: 'db47eaf72#2', text: 'a finding with no location' });
});

test('the owed ids are the card finding ids minus those already judged, and the line names them', () => {
  const c = card('c1', { mergeReview: { findings: owedFindings(scorecard.slice(0, 2)) } });
  assert.deepEqual(owedFindingsOf(c).map((f) => f.id), ['db47eaf72#1', 'db47eaf72#2']);
  assert.deepEqual(owedVerdictFindings(c, new Set()).map((f) => f.id), ['db47eaf72#1', 'db47eaf72#2']);
  assert.deepEqual(owedVerdictFindings(c, new Set(['db47eaf72#1'])).map((f) => f.id), ['db47eaf72#2']);
  assert.equal(verdictsOwedLine(['db47eaf72#1', 'db47eaf72#2']), 'review verdicts owed: db47eaf72#1, db47eaf72#2');
  assert.equal(verdictsOwedLine([]), '');
  assert.deepEqual(owedFindingsOf(card('c2')), []);
});

test('a later landing adds its findings by id and a repeat replaces the same id', () => {
  const first = owedFindings([{ id: 'a#1', text: 'one' }]);
  const second = owedFindings([{ id: 'a#1', text: 'one, reworded' }, { id: 'a#2', text: 'two' }]);
  assert.deepEqual(withOwedFindings(first, second).map((f) => [f.id, f.text]), [['a#1', 'one, reworded'], ['a#2', 'two']]);
});

test('the mail lines name each finding with its id and location', () => {
  const lines = ownedFindingLines(owedFindings(scorecard.slice(0, 1)));
  assert.equal(lines, '  db47eaf72#1 src/main/hive.ts:4606 ' + scorecard[0].text);
});

test('my-tasks.md shows the owed verdicts line for the card, for the Boss and for the worker', () => {
  const c = card('c1', { status: 'blocked', assignee: 'worker-1', mergeReview: { findings: owedFindings(scorecard.slice(0, 2)) } });
  for (const isBoss of [true, false]) {
    const body = renderTaskView({ tasks: [c], agentId: 'worker-1', isBoss, tasksPath: '/t.json', judged: new Set() });
    assert.match(body, /review verdicts owed: db47eaf72#1, db47eaf72#2/);
  }
  const judged = renderTaskView({ tasks: [c], agentId: 'worker-1', isBoss: true, tasksPath: '/t.json', judged: new Set(['db47eaf72#1', 'db47eaf72#2']) });
  assert.doesNotMatch(judged, /review verdicts owed/);
  const plain = renderTaskView({ tasks: [card('c3', { status: 'todo', assignee: 'worker-1' })], agentId: 'worker-1', isBoss: true, tasksPath: '/t.json', judged: new Set() });
  assert.doesNotMatch(plain, /review verdicts owed/);
});

// ---- HiveManager: findings reach the card at the moment they are published -------------

async function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owed-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(tasks);
  const hiveRoot = path.join(home, 'hive');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.writeFileSync(path.join(hiveRoot, 'merge-review-scorecard.json'), JSON.stringify(scorecard));
  return { hive, hiveRoot, get: (id) => hive.tasks().tasks.find((c) => c.id === id) };
}

test('findings landing on a merged card are written to the card with their ids, and only that card', async (t) => {
  const f = await floor(t, [
    card('c1', { status: 'blocked', merges: [{ sha: SHA, repo: '/r', target: 'lime/local' }] }),
    card('c2', { status: 'blocked', merges: [{ sha: 'ffff000001111', repo: '/r', target: 'lime/local' }] }),
    card('c3', { status: 'todo' })
  ]);
  f.hive.recordLandedFindings(scorecard);
  assert.deepEqual(owedFindingsOf(f.get('c1')).map((x) => x.id), ['db47eaf72#1', 'db47eaf72#2']);
  assert.deepEqual(owedFindingsOf(f.get('c2')).map((x) => x.id), ['ffff00000#1']);
  assert.deepEqual(owedFindingsOf(f.get('c3')), []);
});

test('the auto-merged mail block names the owed ids and their locations, and nothing once they are judged', async (t) => {
  const f = await floor(t, [card('c1', { status: 'blocked', merges: [{ sha: SHA, repo: '/r', target: 'lime/local' }] })]);
  f.hive.recordLandedFindings(scorecard);
  const block = f.hive.owedMailBlock(f.get('c1'));
  assert.match(block, /review verdicts owed: db47eaf72#1, db47eaf72#2/);
  assert.match(block, /db47eaf72#1 src\/main\/hive\.ts:4606 /);
  fs.writeFileSync(path.join(f.hiveRoot, 'merge-review-verdicts.json'), JSON.stringify({ 'db47eaf72#1': { verdict: 'fixed' }, 'db47eaf72#2': { verdict: 'false' } }));
  assert.equal(f.hive.owedMailBlock(f.get('c1')), '');
});

test('the close gate never names an id the card does not already show the Boss', async (t) => {
  const f = await floor(t, [card('c1', { status: 'blocked', merges: [{ sha: SHA, repo: '/r', target: 'lime/local' }] })]);
  f.hive.recordLandedFindings(scorecard);
  const gateIds = findingIdsForCard(f.hiveRoot, f.get('c1'));
  assert.deepEqual(gateIds, ['db47eaf72#1', 'db47eaf72#2']);
  assert.deepEqual(owedFindingsOf(f.get('c1')).map((x) => x.id), gateIds);
});

test('a pre-merge review adds its findings to the card owed list, keeping the earlier ones', async (t) => {
  const f = await floor(t, [card('c1', { status: 'doing', mergeReview: { findings: owedFindings([{ id: 'old#1', text: 'earlier head' }]) } })]);
  f.hive.recordOwedFindings('c1', [scorecard[0]]);
  assert.deepEqual(owedFindingsOf(f.get('c1')).map((x) => x.id), ['old#1', 'db47eaf72#1']);
});
