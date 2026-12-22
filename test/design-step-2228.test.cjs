'use strict';

// Card 2228: a card that adds stored state or a lifecycle path gets a design step before its tests step. The worker
// writes a table (state | path | test) in the card brief; Camp reviews it with the merge-review reviewer on the design
// step's stepDone, sends blocking findings back like a merge-review send-back, and advances to tests on a clean review.
// testsReady is refused until that review passed, and the tests handoff must carry one test per table row.
// Origin: card 2195 took 7 merge-review rounds, each a new hole in the same stored triage state.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

// Loaded per test, so a missing module fails each test on its own.
const steps = () => loadTs('src/shared/cardSteps.ts');
const table = () => loadTs('src/shared/designTable.ts');
const patch = () => loadTs('src/main/taskPatch.ts');
const review = () => loadTs('src/main/designReview.ts');

const NOW = '2026-12-09T12:00:00Z';
const SHA = 'b'.repeat(40);
const DESIGN_STEPS = [{ title: 'design', kind: 'design' }, { title: 'tests', kind: 'code' }, { title: 'build', kind: 'code' }];
const TABLE = [
  '## Design',
  '| State | Path | Test |',
  '|---|---|---|',
  '| bossTriage | set on a declined merge | `triage set on decline` |',
  '| bossTriage | cleared when the Boss closes the card | `close clears triage` |',
  '| bossTriage | kept when the review infra is unknown | `unknown review keeps triage` |',
].join('\n');
const ROW_TESTS = ['triage set on decline', 'close clears triage', 'unknown review keeps triage'];
const card = (over = {}) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW, steps: DESIGN_STEPS, ...over });
const ready = (over = {}) => ({ branch: 'w1/red', worktree: '/wt/red', head: SHA, then: 'implement', uncovered: [], ...over });
const passed = (over = {}) => ({ state: 'passed', step: 1, rows: table().parseDesignTable(TABLE).rows, requestedAt: NOW, at: NOW, ...over });
const worker = (body, cards = [card()], extra = {}) => patch().planTaskMessage({
  act: 'task-patch', sender: 'w1', isBoss: false, now: NOW, tasks: cards,
  body: { id: 'c1', ...body }, headOnBranch: () => SHA, ...extra,
});

// --- the step itself -------------------------------------------------------------------------------------------

test('"design" is a work kind, and a design step before the tests step is a valid step list', () => {
  assert.ok(loadTs('src/shared/workKind.ts').WORK_KINDS.includes('design'));
  assert.equal(steps().stepsError(DESIGN_STEPS), undefined);
  assert.equal(table().isDesignStep({ title: 'design', kind: 'design' }), true);
  assert.equal(table().isDesignStep({ title: 'build', kind: 'code' }), false);
});

test('a design step after the tests step is refused: the design is reviewed before any test is written', () => {
  const bad = [{ title: 'tests', kind: 'code' }, { title: 'design', kind: 'design' }, { title: 'build', kind: 'code' }];
  assert.match(String(steps().stepsError(bad)), /design.*before.*tests/i);
});

// --- the table -------------------------------------------------------------------------------------------------

test('the brief table parses to one row per path, with the test name unquoted', () => {
  const p = table().parseDesignTable(`intro text\n\n${TABLE}\n\nmore text`);
  assert.equal(p.error, undefined);
  assert.deepEqual(p.rows.map((r) => r.test), ROW_TESTS);
  assert.equal(p.rows[1].state, 'bossTriage');
  assert.equal(p.rows[1].path, 'cleared when the Boss closes the card');
});

test('a brief with no state | path | test table, or a row with no test, is not a design table', () => {
  assert.match(String(table().parseDesignTable('no table here').error), /table/i);
  const noTest = TABLE + '\n| bossTriage | cleared on escalate |  |';
  assert.match(String(table().parseDesignTable(noTest).error), /cleared on escalate/, 'the error names the row with no test');
});

test('a row whose test name is too short to identify one test is refused at parse, naming the row', () => {
  const short = TABLE + '\n| bossTriage | cleared on restart | `a` |';
  assert.match(String(table().parseDesignTable(short).error), /cleared on restart.*too short/);
  const t = (name) => table().parseDesignTable(TABLE + `\n| bossTriage | cleared on restart | ${name} |`);
  assert.match(String(t('`seven77`').error), /too short/, '7 characters is refused');
  assert.equal(t('`eight888`').error, undefined, '8 characters is accepted');
  assert.match(String(t('`abc   def`').error), /too short/, 'inner whitespace is collapsed before counting (9 raw, 7 collapsed)');
});

const withTest = (cell) => TABLE + '\n| bossTriage | cleared on escalate | ' + cell + ' |';
const RULE = /one literal test title per row.*notes in the Path cell.*one row per generated test/;

test('a Test cell wrapped in single or double quotes is refused with the row named', () => {
  for (const cell of ["'a fresh Hive over a ledger'", '"a fresh Hive over a ledger"', "`'a fresh Hive over a ledger'`"]) {
    const e = String(table().parseDesignTable(withTest(cell)).error);
    assert.match(e, /cleared on escalate/, cell);
    assert.match(e, RULE, cell);
  }
});

test('a Test cell with notes after the closing quote is refused', () => {
  const e = String(table().parseDesignTable(withTest("`'a fresh Hive over a ledger once' (new Hive per round)`")).error);
  assert.match(e, /cleared on escalate/);
  assert.match(e, RULE);
});

test('a Test cell holding a <placeholder> is refused', () => {
  const e = String(table().parseDesignTable(withTest("one per kind: 'a <kind> merge result' (6 tests)")).error);
  assert.match(e, /cleared on escalate/);
  assert.match(e, RULE);
  assert.match(String(table().parseDesignTable(withTest('`a <kind> merge result`')).error), RULE);
});

test('notes after the closing backtick are refused', () => {
  assert.match(String(table().parseDesignTable(withTest('`clears the claim on escalate` (notes)')).error), RULE);
});

test('each "; " part of a Test cell is judged: a quoted second part is refused', () => {
  assert.match(String(table().parseDesignTable(withTest("`a test name`; `'quoted name here'`")).error), RULE);
});

test('a single backtick pair around "; "-joined titles is accepted', () => {
  const r = table().parseDesignTable(withTest('`close clears triage; unknown review keeps triage`'));
  assert.equal(r.error, undefined);
  assert.equal(r.rows[r.rows.length - 1].test, 'close clears triage; unknown review keeps triage');
  assert.match(String(table().parseDesignTable(withTest("`close clears triage; 'quoted name here'`")).error), RULE);
});

test('a backticked title with angle brackets (a generic) is refused, and the error names the generic case', () => {
  const e = String(table().parseDesignTable(withTest('`returns Array<string> for empty input`')).error);
  assert.match(e, /Array<string>/);
  assert.match(e, RULE);
});

test('a plain backticked name, even with an inner apostrophe, is still accepted', () => {
  assert.equal(table().parseDesignTable(withTest('`clears the claim on escalate`')).error, undefined);
  const r = table().parseDesignTable(withTest("`doesn't clear on escalate`"));
  assert.equal(r.error, undefined);
  assert.equal(r.rows[r.rows.length - 1].test, "doesn't clear on escalate");
});

test('the last design table in the brief is the one read, so an appended revision replaces the first', () => {
  const revised = `${TABLE}\n\nRevised:\n| State | Path | Test |\n|---|---|---|\n| claim | released on failure | \`release on failure\` |`;
  assert.deepEqual(table().parseDesignTable(revised).rows.map((r) => r.test), ['release on failure']);
});

test('a plain revision without leading pipes or a separator row supersedes an earlier pipe table', () => {
  const plain = `${TABLE}\n\nRound 2:\nState | Path | Test\nclaim | released on failure | \`release on failure\`\nclaim | cleared on done | \`clear on done\``;
  assert.deepEqual(table().parseDesignTable(plain).rows.map((r) => r.test), ['release on failure', 'clear on done']);
  const noPipesSep = `${TABLE}\n\nState | Path | Test\n--- | --- | ---\nclaim | released on failure | \`release on failure\``;
  assert.deepEqual(table().parseDesignTable(noPipesSep).rows.map((r) => r.test), ['release on failure']);
});

const REV8 = '| State | Path | Test |\n|---|---|---|\n| claim | released on failure | `release on failure` |';

test('a brief holding two tables stores the rows of the later one', () => {
  const p = worker({ stepDone: { step: 1, summary: 'design' } }, [card({ brief: `${TABLE}\n\nREV8:\n${REV8}` })]);
  assert.equal(p.ok, true, p.reason);
  assert.deepEqual(p.patch.designReview.rows.map((r) => r.test), ['release on failure']);
});

test('a table in the stepDone summary wins over the brief tables', () => {
  const p = worker({ stepDone: { step: 1, summary: `design REV8\n${REV8}` } }, [card({ brief: TABLE })]);
  assert.equal(p.ok, true, p.reason);
  assert.deepEqual(p.patch.designReview.rows.map((r) => r.test), ['release on failure']);
});

// --- stepDone on the design step -------------------------------------------------------------------------------

test('the design stepDone is refused when the brief has no design table', () => {
  const p = worker({ stepDone: { step: 1, summary: 'design' } }, [card({ brief: 'no table yet' })]);
  assert.equal(p.ok, false);
  assert.match(p.reason, /design table/i);
});

test('the design stepDone queues the review and does not finish the step: the card stays on design until it passes', () => {
  const p = worker({ stepDone: { step: 1, summary: 'triage table' } }, [card({ brief: TABLE })]);
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.designReview.state, 'pending');
  assert.equal(p.patch.designReview.step, 1);
  assert.deepEqual(p.patch.designReview.rows.map((r) => r.test), ROW_TESTS, 'the reviewed rows are snapshotted, not re-read from a brief edited later');
  const after = { ...card({ brief: TABLE }), ...p.patch };
  assert.equal(steps().currentStep(after).title, 'design');
});

test('a table sent in the same patch as the design stepDone (brief) is the one reviewed', () => {
  const p = worker({ brief: TABLE, stepDone: { step: 1, summary: 'design' } }, [card({ brief: '' })]);
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.designReview.rows.length, ROW_TESTS.length);
});

test('a second design stepDone while its review runs is refused', () => {
  const p = worker({ stepDone: { step: 1, summary: 'again' } }, [card({ brief: TABLE, designReview: { state: 'pending', step: 1, rows: [], requestedAt: NOW } })]);
  assert.equal(p.ok, false);
  assert.match(p.reason, /design review/i);
});

test('after a blocking review the worker resends the design stepDone with the fixed table and a new review is queued', () => {
  const c = card({ brief: TABLE, designReview: { state: 'blocking', step: 1, rows: [], requestedAt: '2026-12-09T11:00:00Z', findings: ['no escalate path'] } });
  const p = worker({ stepDone: { step: 1, summary: 'added the escalate row' } }, [c]);
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.designReview.state, 'pending');
  assert.equal(p.patch.designReview.requestedAt, NOW);
});

// --- testsReady gate -------------------------------------------------------------------------------------------

test('testsReady is refused until the design review passed: none, pending, blocking and failed all refuse', () => {
  for (const designReview of [undefined, { state: 'pending' }, { state: 'blocking', findings: ['x'] }, { state: 'failed' }]) {
    const p = worker({ testsReady: ready() }, [card({ brief: TABLE, designReview })], { testTitlesAt: () => ROW_TESTS });
    assert.equal(p.ok, false, JSON.stringify(designReview));
    assert.match(p.reason, /design review/i, JSON.stringify(designReview));
  }
});

test('testsReady after a passed review with one test per row is accepted', () => {
  const p = worker({ testsReady: ready() }, [card({ brief: TABLE, designReview: passed(), stepsDone: [{ step: 1, summary: 'd', at: NOW }] })], { testTitlesAt: () => [...ROW_TESTS, 'an extra test'] });
  assert.equal(p.ok, true, p.reason);
});

test('a passed review stops being trusted once the card is sent back to its design step (no stepsDone entry for it)', () => {
  const p = worker({ testsReady: ready() }, [card({ brief: TABLE, designReview: passed(), stepsDone: [] })], { testTitlesAt: () => ROW_TESTS });
  assert.equal(p.ok, false);
  assert.match(p.reason, /sent back to its design step/);
});

test('the row-count check refuses a tests handoff missing a row, and names the row', () => {
  const p = worker({ testsReady: ready() }, [card({ brief: TABLE, designReview: passed(), stepsDone: [{ step: 1, summary: 'd', at: NOW }] })], { testTitlesAt: () => ROW_TESTS.slice(0, 2) });
  assert.equal(p.ok, false);
  assert.match(p.reason, /unknown review keeps triage/);
  assert.match(p.reason, /2 of 3|1 row/i);
});

test('the row check reads the rows the review passed, not a brief edited afterwards', () => {
  const edited = `${TABLE}\n\n| State | Path | Test |\n|---|---|---|\n| other | other | \`other\` |`;
  const p = worker({ testsReady: ready() }, [card({ brief: edited, designReview: passed(), stepsDone: [{ step: 1, summary: 'd', at: NOW }] })], { testTitlesAt: () => ROW_TESTS });
  assert.equal(p.ok, true, p.reason);
});

test('when Camp cannot read the test names at the head the tests handoff is refused, not waved through', () => {
  const p = worker({ testsReady: ready() }, [card({ brief: TABLE, designReview: passed(), stepsDone: [{ step: 1, summary: 'd', at: NOW }] })], { testTitlesAt: () => undefined });
  assert.equal(p.ok, false);
  assert.match(p.reason, /test names/i);
});

test('a card with no design step keeps its testsReady unchanged (no review, no row check)', () => {
  const p = worker({ testsReady: ready() }, [card({ steps: undefined })]);
  assert.equal(p.ok, true, p.reason);
});

// --- the review run --------------------------------------------------------------------------------------------

const CLEAN_OUT = { ok: true, stdout: 'REVIEW_BEGIN\nNo defects.\n\`\`\`json\n{"findings": []}\n\`\`\`\nREVIEW_END' };
function harness(cardOver = {}, reviewOut = CLEAN_OUT, depsOver = {}) {
  const cards = { c1: card({ brief: TABLE, designReview: { state: 'pending', step: 1, rows: table().parseDesignTable(TABLE).rows, requestedAt: NOW, summary: 'triage table' }, ...cardOver }) };
  const calls = { jobs: [], patches: [], sendBacks: [], advances: [], tells: [], boss: [], ledger: [] };
  const deps = {
    now: () => Date.parse(NOW),
    card: (id) => cards[id] ?? null,
    runReview: async (job) => { calls.jobs.push(job); if (typeof reviewOut === 'function') return reviewOut(job, cards); return reviewOut; },
    patchCard: (id, fields) => { calls.patches.push(fields); cards[id] = { ...cards[id], ...fields }; },
    sendBack: (cardId, agentId, subject, body) => { calls.sendBacks.push({ cardId, agentId, subject, body }); return { ok: true }; },
    advance: async (agentId, cardId, from, to) => { calls.advances.push({ agentId, cardId, from: from.title, to: to.title }); },
    tell: (agentId, cardId, text) => { calls.tells.push({ agentId, cardId, text }); },
    notifyBoss: (subject, body) => { calls.boss.push({ subject, body }); },
    ledger: (row) => { calls.ledger.push(row); },
  };
  return { r: review().createDesignReview({ ...deps, ...depsOver }), cards, calls };
}
const blockingOut = { ok: true, stdout: 'REVIEW_BEGIN\n\`\`\`json\n{"findings": [{"severity": "blocking", "text": "bossTriage has no path for an escalated card", "scenario": "an escalated card keeps bossTriage set, so it never leaves the Boss lane"}, {"severity": "non-blocking", "text": "name the ledger row"}]}\n\`\`\`\nREVIEW_END' };

test('the reviewer gets the table and a design prompt: missing paths, state that outlives its input, paths with no test', async () => {
  const { r, calls } = harness();
  await r.run('c1');
  assert.equal(calls.jobs.length, 1);
  const job = calls.jobs[0];
  assert.equal(job.cardId, 'c1');
  for (const t of ROW_TESTS) assert.ok(job.prompt.includes(t), `prompt carries row ${t}`);
  assert.match(job.prompt, /missing path/i);
  assert.match(job.prompt, /outlive/i);
  assert.match(job.prompt, /no test/i);
  assert.match(job.prompt, /declined|failed|escalated|unknown/i);
});

test('a clean review passes the design, finishes the step and advances to tests, with no Boss turn', async () => {
  const { r, cards, calls } = harness();
  await r.run('c1');
  assert.equal(cards.c1.designReview.state, 'passed');
  assert.deepEqual(cards.c1.designReview.rows.map((x) => x.test), ROW_TESTS);
  assert.ok(cards.c1.stepsDone.some((d) => d.step === 1 && d.summary === 'triage table'));
  assert.equal(steps().currentStep(cards.c1).title, 'tests');
  assert.deepEqual(calls.advances, [{ agentId: 'w1', cardId: 'c1', from: 'design', to: 'tests' }]);
  assert.equal(calls.sendBacks.length, 0);
  assert.equal(calls.boss.length, 0);
});

test('a blocking finding sends the step back to the worker like a merge-review send-back, with no Boss turn', async () => {
  const { r, cards, calls } = harness({}, blockingOut);
  await r.run('c1');
  assert.equal(cards.c1.designReview.state, 'blocking');
  assert.deepEqual(cards.c1.designReview.findings, ['bossTriage has no path for an escalated card']);
  assert.equal(calls.sendBacks.length, 1);
  assert.equal(calls.sendBacks[0].agentId, 'w1');
  assert.match(calls.sendBacks[0].body, /no path for an escalated card/);
  assert.doesNotMatch(calls.sendBacks[0].body, /name the ledger row/, 'non-blocking findings are not a send-back');
  assert.equal(calls.advances.length, 0);
  assert.equal(calls.boss.length, 0);
  assert.equal(steps().currentStep(cards.c1).title, 'design', 'the step is not finished');
});

test('a refused send-back is recorded and goes to the Boss, since nothing else would move the card', async () => {
  const { r, cards, calls } = harness({}, blockingOut, { sendBack: () => ({ ok: false, reason: 'card is done' }) });
  await r.run('c1');
  assert.equal(cards.c1.designReview.state, 'blocking');
  assert.equal(calls.advances.length, 0);
  assert.equal(calls.boss.length, 1);
  assert.match(calls.boss[0].body, /card is done/);
});

test('a review that fails to run (infra unknown) marks the design failed and tells the worker to resend; no pass, no Boss', async () => {
  for (const out of [{ ok: false, stdout: 'timeout' }, () => { throw new Error('spawn failed'); }]) {
    const { r, cards, calls } = harness({}, out);
    await r.run('c1');
    assert.equal(cards.c1.designReview.state, 'failed');
    assert.equal(calls.advances.length, 0);
    assert.equal(calls.sendBacks.length, 0);
    assert.equal(calls.boss.length, 0);
    assert.equal(calls.tells.length, 1);
    assert.match(calls.tells[0].text, /stepDone/);
  }
});

test('a result for a table the worker has since replaced is discarded, never applied to the new one', async () => {
  const { r, cards, calls } = harness({}, (job, cs) => {
    cs.c1 = { ...cs.c1, designReview: { ...cs.c1.designReview, requestedAt: '2026-12-09T12:05:00Z' } };
    return blockingOut;
  });
  await r.run('c1');
  assert.equal(cards.c1.designReview.state, 'pending');
  assert.equal(calls.sendBacks.length, 0);
  assert.equal(calls.advances.length, 0);
});

test('a result for a card reassigned or closed while the review ran is discarded', async () => {
  for (const change of [{ assignee: 'w2' }, { status: 'done' }]) {
    const { r, cards, calls } = harness({}, (job, cs) => { cs.c1 = { ...cs.c1, ...change }; return blockingOut; });
    await r.run('c1');
    assert.equal(calls.sendBacks.length, 0, JSON.stringify(change));
    assert.equal(calls.advances.length, 0, JSON.stringify(change));
    assert.notEqual(cards.c1.designReview.state, 'blocking', JSON.stringify(change));
  }
});

test('run() does nothing for a card with no pending design review', async () => {
  const { r, calls } = harness({ designReview: passed() });
  await r.run('c1');
  assert.equal(calls.jobs.length, 0);
});

test('reviews left pending by a Camp restart are run again on start', async () => {
  const { r, cards, calls } = harness();
  await r.resumePending(Object.values(cards));
  assert.equal(calls.jobs.length, 1);
  assert.equal(cards.c1.designReview.state, 'passed');
});

test('a row whose Test cell joins several titles with "; " is covered when every part matches a title', () => {
  const rows = [{ state: 's', path: 'p', test: 'close clears triage; unknown review keeps triage' }];
  assert.deepEqual(table().designRowsMissing(rows, ['close clears triage', 'unknown review keeps triage']), []);
});

test('a multi-title row with one part missing is missing, and the refusal names only that part', () => {
  const rows = [{ state: 's', path: 'p', test: 'close clears triage; unknown review keeps triage' }];
  assert.equal(table().designRowsMissing(rows, ['close clears triage']).length, 1);
  assert.deepEqual(table().designPartsMissing(rows[0], ['close clears triage']), ['unknown review keeps triage']);
  const card1 = card({ designReview: passed({ rows }), stepsDone: [{ step: 1 }] });
  const p = worker({ testsReady: ready() }, [card1], { testTitlesAt: () => ['close clears triage'] });
  assert.equal(p.ok, false);
  assert.match(p.reason, /"unknown review keeps triage"/);
  assert.doesNotMatch(p.reason.split('): ')[1], /close clears triage/);
  assert.match(p.reason, /Camp found these titles: "close clears triage"/);
});

test('a too-short part of a multi-title cell is rejected by the parser and reported missing by the gate', () => {
  const tbl = '| State | Path | Test |\n|---|---|---|\n| s | p | close clears triage; s |';
  const parsed = table().parseDesignTable(tbl);
  assert.match(parsed.error, /"s".*too short/);
  const row = { state: 's', path: 'p', test: 'close clears triage; s' };
  assert.deepEqual(table().designPartsMissing(row, ['close clears triage']), ['s']);
  assert.equal(table().designRowsMissing([row], ['close clears triage']).length, 1);
});
