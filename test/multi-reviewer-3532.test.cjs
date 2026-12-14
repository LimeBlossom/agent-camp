'use strict';

// Card 3532: Camp runs more than one Code Reviewer. A new review card goes to the live reviewer with the fewest open
// review cards (tie: seen longest ago), never an archived or OFF one; a reviewer's report is acted on whoever it is;
// a reviewer going archived or OFF hands its todo review cards to the remaining ones.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { OFF_HOME_REVIEW_LOAD, pickReviewer } = loadTs('src/shared/reviewReport.ts');

const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'fixture' };
const src = (id, extra = {}) => ({
  id, title: 'Card ' + id, assignee: 'w1', status: 'doing', project: 'PokeCamp', kind: 'code', steps: [{ title: 'work', kind: 'code' }],
  tokens: TOKENS, dependsOn: [], createdAt: '2026-12-08T09:00:00Z', description: 'x', brief: 'x', notes: '', result: '', ...extra
});
const rv = (id, assignee, of, extra = {}) => ({
  id, title: 'Review ' + of, assignee, status: 'todo', project: 'PokeCamp', kind: 'review', steps: [{ title: 'review', kind: 'code' }],
  merge: false, related: [of], dependsOn: [], createdAt: '2026-12-08T09:00:00Z', description: 'x', reviewOf: { card: of, round: 1, findings: [] }, ...extra
});

async function floor(t, { cards = [], extraReviewer = true, sprigRole = 'Code Reviewer' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rv3532-'));
  t.after(() => rmTree(tmp));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo: null }]));
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'sprig', name: 'Sprigatito', provider: 'claude', cwd: home, role: sprigRole });
  if (extraReviewer) await hive.ensureAgent({ id: 'rowlet', name: 'Rowlet', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  const off = new Set();
  hive.setAgentOff((id) => off.has(id));
  hive.writeTasks(cards);
  const setSeen = (id, ms) => {
    const file = path.join(hive.root(), 'registry.json');
    const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
    reg.agents[id].lastSeen = ms;
    fs.writeFileSync(file, JSON.stringify(reg));
  };
  const card = (id) => hive.readLedger().find((c) => c.id === id);
  return { hive, off, setSeen, card, home };
}

test('two reviewers with 3 and 1 open review cards: the next review card goes to the one with 1', async (t) => {
  const cards = [src('a'), src('b'), src('c'), src('d'), src('n'),
    rv('r1', 'sprig', 'a'), rv('r2', 'sprig', 'b'), rv('r3', 'sprig', 'c'), rv('r4', 'rowlet', 'd')];
  const f = await floor(t, { cards });
  const id = f.hive.openReviewCard('n', {});
  assert.equal(f.card(id).assignee, 'rowlet');
  assert.equal(f.card('n').review.by, 'rowlet');
});

test('new review cards favor the home reviewer within the load bias and spill over beyond it', async (t) => {
  const cases = [
    { name: 'home reviewer below the off-home cost', load: OFF_HOME_REVIEW_LOAD - 1, expected: 'sprig' },
    { name: 'home reviewer above the off-home cost', load: OFF_HOME_REVIEW_LOAD + 1, expected: 'rowlet' }
  ];
  for (const { name, load, expected } of cases) {
    await t.test(name, async (t) => {
      const cards = [src('n')];
      for (let index = 0; index < load; index++) {
        const sourceId = `queued-${index}`;
        cards.push(src(sourceId), rv(`review-${index}`, 'sprig', sourceId));
      }
      const f = await floor(t, { cards, sprigRole: 'Code Reviewer (PokeCamp)' });
      const id = f.hive.openReviewCard('n', {});
      assert.equal(f.card(id).assignee, expected);
      assert.equal(f.card('n').review.by, expected);
    });
  }
});

test('a tie goes to the reviewer seen longest ago', async (t) => {
  const f = await floor(t, { cards: [src('n')] });
  f.setSeen('sprig', 2000);
  f.setSeen('rowlet', 1000);
  assert.equal(f.card(f.hive.openReviewCard('n', {})).assignee, 'rowlet');
});

test('an archived reviewer gets no review card, even with the lighter load', async (t) => {
  const f = await floor(t, { cards: [src('a'), src('n'), rv('r1', 'sprig', 'a')] });
  f.hive.setArchived('rowlet', true, { caller: 'card-close', reason: 'test fixture' });
  assert.equal(f.card(f.hive.openReviewCard('n', {})).assignee, 'sprig');
});

test('an OFF reviewer gets no review card', async (t) => {
  const f = await floor(t, { cards: [src('a'), src('n'), rv('r1', 'sprig', 'a')] });
  f.off.add('rowlet');
  assert.equal(f.card(f.hive.openReviewCard('n', {})).assignee, 'sprig');
});

test('pickReviewer ignores agents of other roles, archived and OFF ones', () => {
  const agents = { a: { role: 'Reviewer' }, b: { role: 'Code Reviewer', archived: true }, c: { role: 'Code Reviewer' }, d: { role: 'Code Reviewer' } };
  assert.equal(pickReviewer(agents, { load: () => 0, off: (id) => id === 'c' }), 'd');
  assert.equal(pickReviewer(agents, { load: () => 0, off: () => true }), undefined);
});

test('a reviewer going archived returns its todo review cards to the other reviewer', async (t) => {
  const cards = [src('a'), src('b'), rv('r1', 'sprig', 'a'), rv('r2', 'sprig', 'b', { status: 'doing' })];
  const f = await floor(t, { cards });
  f.hive.patchTask('a', { review: { by: 'sprig', requestedAt: 'x', stage: 'reviewer', reviewCard: 'r1' } });
  f.hive.setArchived('sprig', true, { caller: 'card-close', reason: 'test fixture' });
  assert.equal(f.card('r1').assignee, 'rowlet');
  assert.equal(f.card('a').review.by, 'rowlet');
  assert.equal(f.card('r2').assignee, 'sprig', 'a card the reviewer is already working stays');
});

test('a reviewer going OFF returns its todo review cards on the next sweep; with none left they stay', async (t) => {
  const f = await floor(t, { cards: [src('a'), rv('r1', 'sprig', 'a')] });
  f.off.add('sprig');
  f.hive.reclaimUnavailablePoolCards();
  assert.equal(f.card('r1').assignee, 'rowlet');
  f.off.add('rowlet');
  f.hive.reclaimUnavailablePoolCards();
  assert.equal(f.card('r1').assignee, 'rowlet', 'no live reviewer: the card waits where it is');
});

test('the merge-review cost row goes to the reviewer that owns the card', async (t) => {
  const f = await floor(t, { cards: [src('n', { review: { by: 'rowlet', requestedAt: 'x', stage: 'merge-review' } }), src('m')] });
  assert.equal(f.hive.mergeReviewRunOptions('n').agentId, 'rowlet');
  f.setSeen('sprig', 1);
  f.setSeen('rowlet', 2);
  assert.equal(f.hive.mergeReviewRunOptions('m').agentId, 'sprig', 'no owner yet: the picked reviewer');
  f.hive.setArchived('rowlet', true, { caller: 'card-close', reason: 'test fixture' });
  assert.equal(f.hive.mergeReviewRunOptions('n').agentId, 'sprig', 'an archived owner is not charged');
});

test('every Code Reviewer is a reviewer agent for the guard; other roles are not', async (t) => {
  const f = await floor(t);
  assert.equal(f.hive.isReviewerAgent('sprig'), true);
  assert.equal(f.hive.isReviewerAgent('rowlet'), true);
  assert.equal(f.hive.isReviewerAgent('w1'), false);
});

test('a typed report from the second reviewer is acted on (an accept on a no-branch card closes the review)', async (t) => {
  const f = await floor(t, { cards: [src('n')] });
  f.setSeen('sprig', 2000);
  f.setSeen('rowlet', 1000);
  const rcId = f.hive.openReviewCard('n', {});
  assert.equal(f.card(rcId).assignee, 'rowlet');
  const dir = path.join(f.hive.root(), 'agents', 'rowlet', 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'm-1.json'), JSON.stringify({
    to: 'boss', act: 'done', cardId: rcId, subject: 'review n: accept', body: 'typed review attached',
    review: { card: 'n', head: 'a'.repeat(40), verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'checked' }], tokens: TOKENS, leftovers: [] }
  }));
  f.hive.routeOnce();
  assert.equal(f.card(rcId).status, 'done', 'the review card closed on the second reviewer\'s report');
  assert.equal(f.card('n').status, 'done', 'the accept closed the reviewed card');
});
