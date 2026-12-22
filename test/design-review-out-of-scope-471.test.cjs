'use strict';

// Card 471: a Boss split moved edge cases to a named follow-up card, but Camp's design review kept re-flagging them
// (card 453 ran 7 rounds) and the Boss's own stepDone was refused on the held design. Fixes: findings that match the
// brief's "OUT OF SCOPE (moved to follow-up card X)" section, when X exists, never block; a Boss stepDone on a held
// design is applied as the override (the step finishes, the review is marked passed); a worker's is still refused.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const table = () => loadTs('src/shared/designTable.ts');
const patch = () => loadTs('src/main/taskPatch.ts');
const review = () => loadTs('src/main/designReview.ts');

const NOW = '2026-12-20T12:00:00Z';
const DESIGN_STEPS = [{ title: 'design', kind: 'design' }, { title: 'tests', kind: 'code' }, { title: 'build', kind: 'code' }];
const TABLE = [
  '## Design',
  '| State | Path | Test |',
  '|---|---|---|',
  '| heldDone | set when a done is held on its card | `held done keyed by card` |',
  '| heldDone | replayed when the card lands | `replay on land` |',
].join('\n');
const OUT_OF_SCOPE = [
  '',
  'OUT OF SCOPE (moved to follow-up card task-468):',
  '- reassigned card drops its pending hold during a Camp restart',
  '- infra-unknown verdict arrives after the card was closed',
  '',
  'Notes: nothing else.',
].join('\n');
const EDGE = 'the pending hold survives a reassigned card after a Camp restart';
const REAL = 'heldDone is never cleared when the card is declined';
const PRIOR_ROW = { state: 'heldDone', path: 'dropped on a Camp restart', test: 'restart drops held done' };
const card = (over = {}) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW, steps: DESIGN_STEPS, ...over });
const out = (findings) => ({ ok: true, stdout: `REVIEW_BEGIN\nFindings.\n\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\`\nREVIEW_END` });
const blocking = (text, scope) => ({ severity: 'blocking', text, scenario: `${text}: the card is left stuck`, ...(scope ? { scope } : {}) });

function harness(round, reviewOut, { brief = TABLE + OUT_OF_SCOPE, extra = { 'task-468': { id: 'task-468', title: 'follow-up', status: 'todo' } } } = {}) {
  const rows = table().parseDesignTable(TABLE).rows;
  const dr = { state: 'pending', step: 1, rows, requestedAt: NOW, summary: 'table', round, ...(round > 1 ? { priorFindings: [EDGE], priorRows: [PRIOR_ROW] } : {}) };
  const cards = { c1: card({ brief, designReview: dr, status: 'review' }), ...extra };
  const calls = { jobs: [], sendBacks: [], advances: [], boss: [], ledger: [], followUps: [] };
  const deps = {
    now: () => Date.parse(NOW),
    card: (id) => cards[id] ?? null,
    runReview: async (job) => { calls.jobs.push(job); return reviewOut; },
    patchCard: (id, fields) => { cards[id] = { ...cards[id], ...fields }; },
    sendBack: (cardId, agentId, subject, body) => { calls.sendBacks.push({ body }); return { ok: true }; },
    advance: async (agentId, cardId, from, to) => { calls.advances.push(to.title); },
    tell: () => {},
    holdForBoss: () => { calls.boss.push('held'); },
    notifyBoss: (subject, body) => { calls.boss.push(subject); },
    ledger: (row) => { calls.ledger.push(row); },
    fileFollowUp: (cardId, findings) => { calls.followUps.push(findings); return { ok: true, cardId: 'fu' }; },
  };
  return { r: review().createDesignReview(deps), cards, calls };
}

test('a carried-forward finding that matches the OUT OF SCOPE section of an existing card does not block', async () => {
  const { r, cards, calls } = harness(6, out([blocking(EDGE, 'fix')]));
  await r.run('c1');
  assert.equal(calls.sendBacks.length, 0);
  assert.equal(calls.boss.length, 0, 'not held for the Boss');
  assert.equal(cards.c1.designReview.state, 'passed');
  assert.deepEqual(calls.advances, ['tests']);
  assert.equal(calls.followUps.length, 0, 'it already has a card: no second follow-up is filed');
});

test('a finding outside the out-of-scope section still blocks beside one that matches', async () => {
  const { r, cards, calls } = harness(2, out([blocking(EDGE, 'fix'), blocking(REAL, 'fix')]));
  await r.run('c1');
  assert.equal(calls.sendBacks.length, 1);
  assert.match(calls.sendBacks[0].body, /declined/);
  assert.doesNotMatch(calls.sendBacks[0].body, /Camp restart/);
  assert.equal(cards.c1.designReview.state, 'blocking');
});

test('a short out-of-scope item (one long word) does not drop a real finding sharing that word', async () => {
  const brief = TABLE + '\nOUT OF SCOPE (moved to follow-up card task-468):\n- Camp restart\n';
  const real = 'the held done is lost on a restart so the card is stuck';
  const { r, cards, calls } = harness(2, out([blocking(real, 'fix')]), { brief });
  await r.run('c1');
  assert.equal(calls.sendBacks.length, 1);
  assert.equal(cards.c1.designReview.state, 'blocking');
});

test('an OUT OF SCOPE section naming a card that does not exist drops nothing', async () => {
  const { r, calls } = harness(2, out([blocking(EDGE, 'fix')]), { extra: {} });
  await r.run('c1');
  assert.equal(calls.sendBacks.length, 1);
});

test('the reviewer prompt lists the moved items and omits matching carried-forward findings', async () => {
  const { r, calls } = harness(6, out([]));
  await r.run('c1');
  const prompt = calls.jobs[0].prompt;
  assert.match(prompt, /task-468/);
  assert.match(prompt, /reassigned card drops its pending hold/);
  const previous = prompt.split("Previous round's findings:")[1].split("Previous round's table:")[0];
  assert.doesNotMatch(previous, /Camp restart/, 'the carried finding is not handed to the reviewer again');
});

const heldCard = () => card({
  brief: TABLE, designReview: { state: 'blocking', held: true, step: 1, rows: table().parseDesignTable(TABLE).rows, requestedAt: NOW, round: 5, findings: [EDGE] },
});
const stepDone = (sender, isBoss) => patch().planTaskMessage({ act: 'task-patch', sender, isBoss, now: NOW, tasks: [heldCard()], body: { id: 'c1', stepDone: { step: 1, summary: 'design accepted' } } });

test('a Boss stepDone on a held design is applied: the step finishes and the review passes', () => {
  const p = stepDone('god-1', true);
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.designReview.state, 'passed');
  assert.equal(p.patch.designReview.held, undefined);
  assert.equal(p.patch.stepsDone.length, 1);
  assert.equal(p.patch.stepsDone[0].step, 1);
  assert.equal(p.patch.designReview.rows.length, 2, 'the rows the tests gate reads are kept');
});

test('the harness cannot override a held design: its stepDone is refused like a worker\'s', () => {
  const p = stepDone('harness', true);
  assert.equal(p.ok, false);
  assert.match(p.reason, /held for the Boss/);
});

test('a worker stepDone on a held design is still refused', () => {
  const p = stepDone('w1', false);
  assert.equal(p.ok, false);
  assert.match(p.reason, /held for the Boss/);
});

// Seeded from card 453's real brief line and its round-7 priorFindings.
const REAL_453_BRIEF = TABLE + '\nRecovery: a done source is replayed when the card lands.\nOUT OF SCOPE (moved to follow-up card 453b): done source parked with a held done (T3f), done-and-merged source with no held done (T2b), G0 ordering relative to the review sweep, deleteTask call site of clearReviewerStampFor.\nRecovery: after a restart the sweep re-reads the stamp.';

test('the real 453 inline brief line resolves through the follow-up card title and yields the moved items', () => {
  const items = review().outOfScopeItems(REAL_453_BRIEF, (t) => t === '453b');
  assert.equal(items.card, '453b');
  assert.equal(items.items.length, 4);
  assert.equal(items.items[0], 'done source parked with a held done (T3f)');
  assert.ok(!items.items.some((i) => /^Recovery/.test(i)));
});

test('a follow-up card named by its title label ("453b: ...") counts as existing and the moved list reaches the prompt', async () => {
  const extra = { 'task-20261220203606-468': { id: 'task-20261220203606-468', title: '453b: stranded-review edge cases', status: 'todo' } };
  const { r, calls, cards } = harness(2, out([blocking(REAL, 'fix')]), { brief: REAL_453_BRIEF, extra });
  cards.c1.related = ['task-20261220203606-468'];
  await r.run('c1');
  assert.match(calls.jobs[0].prompt, /done source parked with a held done/);
  assert.match(calls.jobs[0].prompt, /clearReviewerStampFor/);
});

test('a finding restating a moved item does not block, one the matcher cannot catch is deferred by scope outside', async () => {
  const extra = { 'task-20261220203606-468': { id: 'task-20261220203606-468', title: '453b: stranded-review edge cases', status: 'todo' } };
  const restated = 'A done source parked with a held done is never replayed when the card lands';
  const { r, cards, calls } = harness(3, out([blocking(restated, 'outside'), blocking('deleteTask never clears the reviewer stamp', 'outside')]), { brief: REAL_453_BRIEF, extra });
  cards.c1.related = ['task-20261220203606-468'];
  await r.run('c1');
  assert.equal(calls.sendBacks.length, 0);
  assert.equal(cards.c1.designReview.state, 'passed');
});

test('a Boss override on a held design advances the card assignee, not the Boss', () => {
  const { stepAdvanceAgent } = loadTs('src/shared/cardSteps.ts');
  const p = stepDone('god-1', true);
  assert.equal(stepAdvanceAgent('god-1', p.patch, 'w1'), 'w1');
  assert.equal(stepAdvanceAgent('w1', { designReview: { state: 'passed' } }, 'w1'), 'w1');
  assert.equal(stepAdvanceAgent('god-1', { designReview: { state: 'passed' } }, 'w1'), 'god-1');
});
