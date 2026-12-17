'use strict';

// Card 3437: Camp's design review must converge. Card 3424 (a small fix) went through 9 design send-backs on
// 12-09: each round found new edge arms, the table grew to 35 rows, the harness escalated the model every round from
// the third, and the tests step then refused finish_card because 32 rows had no test.
// The bound: the reviewer tags each finding with a scope. "outside" (a path the card's fix does not change) never
// sends back, at any round; it goes to a follow-up card the harness files. "new" (a gap the previous round could not
// have seen, on a row or path its table did not have) sends back only in rounds 1 and 2; from round 3 it goes to the
// follow-up card too. A round whose blocking findings all go to the follow-up passes and advances. A design
// send-back never escalates the model: the model is not failing, the target moves.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const steps = () => loadTs('src/shared/cardSteps.ts');
const table = () => loadTs('src/shared/designTable.ts');
const patch = () => loadTs('src/main/taskPatch.ts');
const review = () => loadTs('src/main/designReview.ts');
const mergeReview = () => loadTs('src/main/mergeReview.ts');

const NOW = '2026-12-09T12:00:00Z';
const DESIGN_STEPS = [{ title: 'design', kind: 'design' }, { title: 'tests', kind: 'code' }, { title: 'build', kind: 'code' }];
const TABLE = [
  '## Design',
  '| State | Path | Test |',
  '|---|---|---|',
  '| heldDone | set when a done is held on its card | `held done keyed by card` |',
  '| heldDone | replayed when the card lands | `replay on land` |',
].join('\n');
const PRIOR_ROW = { state: 'heldDone', path: 'dropped on a Camp restart', test: 'restart drops held done' };
const PRIOR_FINDING = 'heldDone has no path for a reassigned card';
const card = (over = {}) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW, steps: DESIGN_STEPS, ...over });
const worker = (body, cards) => patch().planTaskMessage({
  act: 'task-patch', sender: 'w1', isBoss: false, now: NOW, tasks: cards, body: { id: 'c1', ...body },
});

const out = (findings) => ({ ok: true, stdout: `REVIEW_BEGIN\nFindings.\n\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\`\nREVIEW_END` });
const blocking = (text, scope) => ({ severity: 'blocking', text, scenario: `${text}: the card is left stuck`, ...(scope ? { scope } : {}) });

function harness(round, reviewOut, depsOver = {}, cardOver = {}) {
  const rows = table().parseDesignTable(TABLE).rows;
  const dr = { state: 'pending', step: 1, rows, requestedAt: NOW, summary: 'held done table', round, ...(round > 1 ? { priorFindings: [PRIOR_FINDING], priorRows: [PRIOR_ROW] } : {}) };
  const cards = { c1: card({ brief: TABLE, designReview: dr, ...cardOver }) };
  const calls = { jobs: [], patches: [], sendBacks: [], advances: [], tells: [], boss: [], ledger: [], followUps: [] };
  const deps = {
    now: () => Date.parse(NOW),
    card: (id) => cards[id] ?? null,
    runReview: async (job) => { calls.jobs.push(job); return reviewOut; },
    patchCard: (id, fields) => { calls.patches.push(fields); cards[id] = { ...cards[id], ...fields }; },
    sendBack: (cardId, agentId, subject, body) => { calls.sendBacks.push({ cardId, agentId, subject, body }); return { ok: true }; },
    advance: async (agentId, cardId, from, to) => { calls.advances.push({ agentId, cardId, from: from.title, to: to.title }); },
    tell: (agentId, cardId, text) => { calls.tells.push({ agentId, cardId, text }); },
    notifyBoss: (subject, body) => { calls.boss.push({ subject, body }); },
    ledger: (row) => { calls.ledger.push(row); },
    fileFollowUp: (cardId, findings) => { calls.followUps.push({ cardId, findings }); return { ok: true, cardId: `followup-${cardId}` }; },
  };
  return { r: review().createDesignReview({ ...deps, ...depsOver }), cards, calls };
}

// --- the bound -------------------------------------------------------------------------------------------------

test('new scope is bounded after round 2', () => {
  assert.equal(review().DESIGN_NEW_SCOPE_LAST_ROUND, 2);
});

test('a round-3 review whose blocking findings are all new scope passes with a follow-up card: no send-back, step advances', async () => {
  const { r, cards, calls } = harness(3, out([blocking('heldDone has no path for reassign A->B->A', 'new'), blocking('ledger unreadable in the catch arm', 'new')]), {}, { status: 'review' });
  await r.run('c1');
  assert.equal(calls.sendBacks.length, 0, 'new-scope findings after round 2 never send back');
  assert.equal(calls.followUps.length, 1, 'one follow-up card holds them');
  assert.equal(calls.followUps[0].cardId, 'c1');
  assert.deepEqual(calls.followUps[0].findings, ['heldDone has no path for reassign A->B->A', 'ledger unreadable in the catch arm']);
  assert.equal(cards.c1.designReview.state, 'passed');
  assert.equal(cards.c1.designReview.followUp, 'followup-c1', 'the passed review names the follow-up card');
  assert.equal(calls.advances.length, 1);
  assert.equal(calls.advances[0].to, 'tests');
  assert.equal(steps().currentStep(cards.c1).title, 'tests');
  assert.ok(calls.ledger.some((l) => l.kind === 'design-review' && l.state === 'passed' && l.followUp === 'followup-c1'));
});

test('an outside-scope finding never sends back, in any round; it goes to the follow-up card and the round passes', async () => {
  for (const round of [1, 2, 3]) {
    const { r, cards, calls } = harness(round, out([blocking('the merge gate should also re-key its own holds', 'outside')]), {}, { status: 'review' });
    await r.run('c1');
    assert.equal(calls.sendBacks.length, 0, `round ${round}`);
    assert.equal(calls.followUps.length, 1, `round ${round}`);
    assert.equal(cards.c1.designReview.state, 'passed', `round ${round}`);
    assert.equal(calls.advances.length, 1, `round ${round}`);
  }
});

test('a mixed round sends back only the in-scope findings and files the rest as a follow-up', async () => {
  const { r, cards, calls } = harness(3, out([blocking(PRIOR_FINDING.replace('has no', 'still has no'), 'fix'), blocking('a no-cardId re-hold edge', 'new'), blocking('the gate holds too', 'outside')]), {}, { status: 'review' });
  await r.run('c1');
  assert.equal(calls.sendBacks.length, 1);
  assert.match(calls.sendBacks[0].body, /still has no path for a reassigned card/);
  assert.doesNotMatch(calls.sendBacks[0].body, /no-cardId re-hold|the gate holds too/, 'follow-up findings are not in the send-back');
  assert.equal(calls.followUps.length, 1);
  assert.deepEqual(calls.followUps[0].findings, ['a no-cardId re-hold edge', 'the gate holds too']);
  assert.match(calls.sendBacks[0].body, /followup-c1/, 'the worker is told where the rest went, so it does not add rows for them');
  assert.equal(cards.c1.designReview.state, 'blocking');
  assert.equal(calls.advances.length, 0);
});

test('in rounds 1 and 2 a new-scope finding still sends back', async () => {
  for (const round of [1, 2]) {
    const { r, calls } = harness(round, out([blocking('heldDone has no path for a closed card', 'new')]));
    await r.run('c1');
    assert.equal(calls.sendBacks.length, 1, `round ${round}`);
    assert.equal(calls.followUps.length, 0, `round ${round}`);
  }
});

test('a finding with no scope tag counts as in scope and sends back, as before card 3437', async () => {
  const { r, calls } = harness(4, out([blocking('heldDone has no path for an escalated card')]));
  await r.run('c1');
  assert.equal(calls.sendBacks.length, 1);
  assert.equal(calls.followUps.length, 0);
});

test('a refused follow-up does not lose the findings: the Boss gets them, and the round still passes', async () => {
  const { r, cards, calls } = harness(3, out([blocking('a reassign edge', 'new')]), { fileFollowUp: () => ({ ok: false, reason: 'ledger unreadable' }) }, { status: 'review' });
  await r.run('c1');
  assert.equal(calls.sendBacks.length, 0);
  assert.equal(cards.c1.designReview.state, 'passed');
  assert.equal(calls.boss.length, 1);
  assert.match(calls.boss[0].body, /a reassign edge/);
  assert.match(calls.boss[0].body, /ledger unreadable/);
});

test('non-blocking findings never file a follow-up card', async () => {
  const { r, calls } = harness(3, out([{ severity: 'non-blocking', text: 'name the ledger row', scope: 'outside' }]));
  await r.run('c1');
  assert.equal(calls.followUps.length, 0);
  assert.equal(calls.advances.length, 1);
});

// --- what the reviewer is told ---------------------------------------------------------------------------------

test('the reviewer prompt carries the round, the previous round\'s findings and table, and the scope tags', async () => {
  const { r, calls } = harness(3, out([]));
  await r.run('c1');
  const prompt = calls.jobs[0].prompt;
  assert.match(prompt, /round 3/i);
  assert.ok(prompt.includes(PRIOR_FINDING), 'the previous findings, so the reviewer can tell a gap it could have seen');
  assert.ok(prompt.includes(PRIOR_ROW.path), 'the previous table, so the reviewer can tell a row that is new');
  assert.match(prompt, /"scope"/);
  assert.match(prompt, /\boutside\b/);
  assert.match(prompt, /\bnew\b/);
  assert.match(prompt, /paths? the (card's )?fix changes/i, 'rows are judged against the paths the fix changes');
});

test('round 1 has no previous round in the prompt', async () => {
  const { r, calls } = harness(1, out([]));
  await r.run('c1');
  assert.match(calls.jobs[0].prompt, /round 1/i);
  assert.ok(!calls.jobs[0].prompt.includes(PRIOR_FINDING));
});

test('the parsed review keeps each finding\'s scope', () => {
  const p = mergeReview().parseReview(out([blocking('a', 'new'), blocking('b', 'outside'), blocking('c', 'fix'), blocking('d')]).stdout);
  assert.deepEqual(p.items.map((i) => i.scope), ['new', 'outside', 'fix', undefined]);
  const s = mergeReview().parseReview(`REVIEW_FINDINGS ${JSON.stringify({ findings: [blocking('e', 'new')] })}\nREVIEW_BEGIN\nx\nREVIEW_END`);
  assert.equal(s.items[0].scope, 'new');
});

// --- the round survives the stepDone that replaces the pending state -------------------------------------------

test('the first design stepDone is round 1', () => {
  const p = worker({ stepDone: { step: 1, summary: 'd' } }, [card({ brief: TABLE })]);
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.designReview.round, 1);
});

test('a stepDone after a blocking review is the next round and carries that round\'s findings and rows', () => {
  const prior = { state: 'blocking', step: 1, rows: [PRIOR_ROW], requestedAt: NOW, at: NOW, findings: [PRIOR_FINDING], round: 2 };
  const p = worker({ stepDone: { step: 1, summary: 'd' } }, [card({ brief: TABLE, designReview: prior })]);
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.designReview.state, 'pending');
  assert.equal(p.patch.designReview.round, 3);
  assert.deepEqual(p.patch.designReview.priorFindings, [PRIOR_FINDING]);
  assert.deepEqual(p.patch.designReview.priorRows, [PRIOR_ROW]);
});

test('a blocking review stored before card 3437 (no round) counts as round 1', () => {
  const prior = { state: 'blocking', step: 1, rows: [PRIOR_ROW], requestedAt: NOW, at: NOW, findings: [PRIOR_FINDING] };
  const p = worker({ stepDone: { step: 1, summary: 'd' } }, [card({ brief: TABLE, designReview: prior })]);
  assert.equal(p.patch.designReview.round, 2);
});

test('a stepDone after a review that failed to run retries the same round with the same previous findings', () => {
  const prior = { state: 'failed', step: 1, rows: [PRIOR_ROW], requestedAt: NOW, at: NOW, reason: 'timeout', round: 3, priorFindings: [PRIOR_FINDING], priorRows: [PRIOR_ROW] };
  const p = worker({ stepDone: { step: 1, summary: 'd' } }, [card({ brief: TABLE, designReview: prior })]);
  assert.equal(p.patch.designReview.round, 3);
  assert.deepEqual(p.patch.designReview.priorFindings, [PRIOR_FINDING]);
});

// --- a design send-back never escalates ------------------------------------------------------------------------

async function floor(t, cardOver) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-design-bound-3437-'));
  t.after(() => rmTree(home));
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', difficulty: 'normal', dependsOn: [], createdAt: NOW, steps: DESIGN_STEPS, ...cardOver }]);
  return { hive, cardNow: () => hive.tasks().tasks.find((x) => x.id === 'c') };
}

test('a design send-back at or past the review escalation count does not escalate the model', async (t) => {
  const { REVIEW_ESCALATE_AT } = loadTs('src/main/hive.ts');
  const { hive, cardNow } = await floor(t, { sendBacks: REVIEW_ESCALATE_AT + 3 });
  const sent = hive.sendDesignBack('c', 'w1', 'Design review: c needs changes', 'fix the table');
  assert.equal(sent.ok, true, sent.reason);
  const c = cardNow();
  assert.ok(c.escalation === undefined || c.escalation === null, `no escalation, got ${JSON.stringify(c.escalation)}`);
  assert.equal((c.escalationHistory ?? []).length, 0);
  assert.doesNotMatch(String(c.notes ?? ''), /escalat/i);
});

test('a design send-back does not count toward a later merge-review escalation', async (t) => {
  const { hive, cardNow } = await floor(t, {});
  for (let i = 0; i < 9; i++) hive.sendDesignBack('c', 'w1', 'Design review: c needs changes', `round ${i + 1}`);
  const c = cardNow();
  assert.ok(c.escalation === undefined || c.escalation === null);
  assert.equal(c.sendBacks ?? 0, 0, 'design rounds are counted on designReview.round, not in sendBacks');
});

// --- the Boss narrows a passed design --------------------------------------------------------------------------
// On 3424 the Boss moved 32 of 35 passed rows to card 3436, but the tests gate still read the rows snapshotted at
// pass, so the Boss had to change step 1's kind to get past it. designRows lets the Boss keep a subset of the passed
// rows (listed by their test names); the gate then asks only for those.

const SHA = 'a'.repeat(40);
const ready = () => ({ branch: 'w1/red', worktree: '/wt/red', head: SHA, then: 'implement', uncovered: [] });
const passedCard = () => card({ brief: TABLE, designReview: { state: 'passed', step: 1, rows: table().parseDesignTable(TABLE).rows, requestedAt: NOW, at: NOW }, stepsDone: [{ step: 1, summary: 'd', at: NOW }] });
const bossPatch = (body, cards) => patch().planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, now: NOW, tasks: cards, body: { id: 'c1', ...body } });
const readyAt = (c, titles) => patch().planTaskMessage({ act: 'task-patch', sender: 'w1', isBoss: false, now: NOW, tasks: [c], body: { id: 'c1', testsReady: ready() }, headOnBranch: () => SHA, testTitlesAt: () => titles });

test('the Boss narrows a passed design with designRows, and the tests gate then asks only for the kept rows', () => {
  const c = passedCard();
  assert.equal(readyAt(c, ['held done keyed by card']).ok, false, 'before narrowing, a missing row refuses');
  const p = bossPatch({ designRows: ['held done keyed by card'] }, [c]);
  assert.equal(p.ok, true, p.reason);
  assert.deepEqual(p.patch.designReview.rows.map((r) => r.test), ['held done keyed by card']);
  assert.equal(p.patch.designReview.state, 'passed');
  const after = { ...c, ...p.patch };
  const g = readyAt(after, ['held done keyed by card']);
  assert.equal(g.ok, true, g.reason);
});

test('designRows keeps only rows the review passed: an unknown test name is refused', () => {
  const p = bossPatch({ designRows: ['held done keyed by card', 'a row nobody reviewed'] }, [passedCard()]);
  assert.equal(p.ok, false);
  assert.match(p.reason, /a row nobody reviewed/);
});

test('designRows needs a passed design review', () => {
  const c = card({ brief: TABLE, designReview: { state: 'blocking', step: 1, rows: table().parseDesignTable(TABLE).rows, requestedAt: NOW, findings: ['x'] } });
  const p = bossPatch({ designRows: ['held done keyed by card'] }, [c]);
  assert.equal(p.ok, false);
  assert.match(p.reason, /passed/);
});

test('a worker cannot narrow its own design', () => {
  const p = worker({ designRows: ['held done keyed by card'] }, [passedCard()]);
  assert.equal(p.ok, false);
  assert.match(p.reason, /designRows/);
});
