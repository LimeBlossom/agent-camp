'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { runSubscriptionReview, pickSubscriptionEngine, NO_REVIEW_ENGINE } = loadTs('src/main/subscriptionReview.ts');
const { createDesignReview } = loadTs('src/main/designReview.ts');
const { parseReview } = loadTs('src/main/mergeReview.ts');
const { routedRunReview, designReviewEngine, runDesignReviewOnEngine, CLAUDE_CLI_ENGINE } = loadTs('src/main/reviewRoute.ts');

const REPLY = 'Looks fine except one row.\n```json\n{"findings":[{"severity":"blocking","text":"row 2 has no test","scope":"fix","scenario":"the row 2 clear path can break with every test still passing"}]}\n```';

test('credit refused: the review runs on the claude engine and parseReview reads the verdict', async () => {
  const calls = [];
  const r = await runSubscriptionReview('/tmp/t', 'PROMPT', {
    find: (n) => (n === 'claude' ? '/bin/claude' : n === 'codex' ? '/bin/codex' : null), timeoutSec: 5,
    exec: async (bin, args, o) => { calls.push({ bin, args, input: o.input }); return { code: 0, stdout: REPLY }; }
  });
  assert.equal(r.ok, true); assert.equal(r.engine, 'claude');
  assert.equal(calls[0].bin, '/bin/claude'); assert.match(calls[0].input, /PROMPT/);
  const p = parseReview(r.stdout);
  assert.equal(p.items.length, 1); assert.equal(p.items[0].severity, 'blocking'); assert.equal(p.items[0].scope, 'fix');
});

test('claude missing: falls to codex; neither: null', async () => {
  assert.equal(pickSubscriptionEngine((n) => (n === 'codex' ? '/c' : null)).id, 'codex');
  assert.equal(await runSubscriptionReview('/t', 'p', { find: () => null, exec: async () => { throw new Error('no'); }, timeoutSec: 1 }), null);
});

function harness(runReview) {
  const log = { patches: [], tells: [], boss: [], ledger: [] };
  const dr = { state: 'pending', step: 1, rows: [], requestedAt: 'r1' };
  const card = { id: 'c1', assignee: 'w1', status: 'doing', brief: 'b', designReview: dr, steps: [] };
  const rev = createDesignReview({
    now: () => 0, card: () => card, runReview,
    patchCard: (id, f) => log.patches.push(f), sendBack: () => ({ ok: true }), advance: () => {},
    tell: (a, c, t) => log.tells.push(t), notifyBoss: (s, b) => log.boss.push(s), ledger: (r) => log.ledger.push(r),
    fileFollowUp: () => ({ ok: true })
  });
  return { rev, log };
}

test('no engine available: one refusal, worker told not to resend, Boss told, ledger loud', async () => {
  const { rev, log } = harness(async () => ({ ok: false, stdout: NO_REVIEW_ENGINE + ': API credit refused' }));
  await rev.run('c1');
  assert.equal(log.patches.length, 1); assert.equal(log.patches[0].designReview.state, 'failed');
  assert.equal(log.tells.length, 1); assert.match(log.tells[0], /Do NOT send the design stepDone again/);
  assert.doesNotMatch(log.tells[0], /Send the design stepDone again to queue/);
  assert.equal(log.boss.length, 1);
  assert.equal(log.ledger[0].noEngine, true);
});

test('subscription verdict is recorded through the design review', async () => {
  const { rev, log } = harness(async () => runSubscriptionReview('/t', 'p', { find: () => '/bin/claude', timeoutSec: 1, exec: async () => ({ code: 0, stdout: REPLY }) }));
  await rev.run('c1');
  assert.ok(log.ledger.some((l) => l.kind === 'design-review' && l.state !== 'failed'), JSON.stringify(log.ledger));
});

test('routedRunReview with no engine reaches the designReview noEngine branch', async () => {
  const { routedRunReview } = loadTs('src/main/reviewRoute.ts');
  const run = routedRunReview({ refusal: () => 'credit exhausted', hasKey: () => true, engine: () => null,
    runCredit: async () => ({ ok: true, stdout: '' }), runEngine: async () => ({ ok: true, stdout: '' }), log: () => {} });
  const { rev, log } = harness((job) => run({ ...job, cardId: 'c1' }));
  await rev.run('c1');
  assert.match(log.tells[0], /Do NOT send the design stepDone again/);
  assert.equal(log.boss.length, 1);
  assert.equal(log.ledger[0].noEngine, true);
});

// The index.ts wiring, rebuilt from the same helpers: credit refused -> engine pick -> branch.
function wired({ base, bins, execOut }) {
  const logs = []; const calls = []; let credit = 0; let cli = 0;
  const find = (n) => bins[n] ?? null;
  const run = routedRunReview({
    refusal: () => 'credit exhausted', hasKey: () => true,
    engine: () => designReviewEngine(base, find),
    log: (e) => logs.push(e),
    runCredit: async () => { credit++; return { ok: true, stdout: 'x' }; },
    runEngine: (job, engine) => runDesignReviewOnEngine({
      engine, prompt: job.prompt, cwd: '/tmp/t', find, timeoutSec: 5,
      run: async () => { cli++; return { code: 0, stdout: JSON.stringify({ result: REPLY }) }; },
      exec: async (bin, args, o) => { calls.push(bin); return { code: 0, stdout: execOut ?? REPLY }; }
    })
  });
  return { run, logs, calls, counts: () => ({ credit, cli }) };
}

test('refused, Codex only: design review runs on codex and the verdict is recorded', async () => {
  const w = wired({ base: null, bins: { codex: '/bin/codex' } });
  assert.equal(designReviewEngine(null, (n) => (n === 'codex' ? '/c' : null)), 'subscription');
  const { rev, log } = harness(w.run);
  await rev.run('c1');
  assert.deepEqual(w.calls, ['/bin/codex']); assert.deepEqual(w.counts(), { credit: 0, cli: 0 });
  assert.notEqual(log.ledger[0]?.noEngine, true);
  assert.ok(log.patches.length >= 1); assert.notEqual(log.patches[0].designReview.state, 'failed');
});

test('refused, Claude CLI engine picked: goes through runEngineReview, not the subscription pair', async () => {
  const w = wired({ base: CLAUDE_CLI_ENGINE, bins: {} });
  const out = await w.run({ prompt: 'P', brief: 'B' });
  assert.equal(w.counts().cli, 1); assert.equal(w.calls.length, 0); assert.equal(out.ok, true);
});

test('refused, nothing installed: engine null, none route, one noEngine refusal', async () => {
  assert.equal(designReviewEngine(null, () => null), null);
  const w = wired({ base: null, bins: {} });
  const out = await w.run({ prompt: 'P', brief: 'B', cardId: 'c1' });
  assert.equal(out.ok, false); assert.ok(out.stdout.startsWith(NO_REVIEW_ENGINE));
  assert.equal(w.logs[0].kind, 'review-skipped');
});

function mutable(runReview) {
  const log = { boss: [], bossBody: [], tells: [], ledger: [], runs: 0 };
  const card = { id: 'c1', assignee: 'w1', status: 'doing', brief: 'b', steps: [], designReview: { state: 'pending', step: 1, rows: [], requestedAt: 'r1' } };
  const rev = createDesignReview({
    now: () => 0, card: () => card, runReview: async (j) => { log.runs++; return runReview(j); },
    patchCard: (id, f) => Object.assign(card, f), sendBack: () => ({ ok: true }), advance: () => {},
    tell: (a, c, x) => log.tells.push(x), notifyBoss: (s, b) => { log.boss.push(s); log.bossBody.push(b); }, ledger: (r) => log.ledger.push(r),
    fileFollowUp: () => ({ ok: true })
  });
  return { rev, log, card };
}
// Real path: a stepDone on a failed review goes through taskPatch's planTaskMessage (designRound).
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const DTABLE = ['## Design', '| State | Path | Test |', '|---|---|---|', '| heldDone | set when a done is held on its card | `held done keyed by card` |'].join('\n');
const resend = (card) => {
  const NOW = '2026-12-09T12:00:00Z';
  const c = { ...card, brief: DTABLE, createdAt: NOW, project: 'PokeCamp', dependsOn: [], steps: [{ title: 'design', kind: 'design' }, { title: 'tests', kind: 'code' }] };
  const p = planTaskMessage({ act: 'task-patch', sender: 'w1', isBoss: false, now: NOW, tasks: [c], body: { id: 'c1', stepDone: { step: 1, summary: 'd' } } });
  assert.ok(p.patch && p.patch.designReview, JSON.stringify(p));
  card.designReview = p.patch.designReview;
};

test('Boss notice follows the actual reason: no key is not a refusal', async () => {
  const { rev, log } = mutable(async () => ({ ok: false, stdout: NO_REVIEW_ENGINE + ': no Anthropic API key for the reviewer' }));
  await rev.run('c1');
  assert.match(log.bossBody[0], /no Anthropic API key/); assert.doesNotMatch(log.bossBody[0], /credit refused/);
});

test('resending a no-engine failure messages the Boss once; an engine appearing re-runs it', async () => {
  let up = false;
  const { rev, log, card } = mutable(async () => (up ? { ok: true, stdout: 'REVIEW_BEGIN\nLooks fine.\n```json\n[]\n```\nREVIEW_END' } : { ok: false, stdout: NO_REVIEW_ENGINE + ': x' }));
  await rev.run('c1'); resend(card); await rev.run('c1'); resend(card); await rev.run('c1');
  assert.equal(log.boss.length, 1); assert.equal(log.tells.length, 3);
  await rev.retryNoEngine([card], () => up);
  assert.equal(log.runs, 3);
  resend(card); card.designReview.noEngine = true; card.designReview.state = 'failed';
  up = true;
  await rev.retryNoEngine([card], () => up);
  assert.equal(log.runs, 4); assert.notEqual(card.designReview.state, 'failed');
});

test('after an app restart a no-engine resend does not notify the Boss again', async () => {
  const noEngine = async () => ({ ok: false, stdout: NO_REVIEW_ENGINE + ': x' });
  const a = mutable(noEngine);
  await a.rev.run('c1');
  assert.equal(a.log.boss.length, 1);
  const b = mutable(noEngine); // fresh instance: the in-memory state is gone
  b.card.designReview = { ...a.card.designReview, state: 'pending', requestedAt: 'r2' };
  await b.rev.run('c1');
  assert.equal(b.log.boss.length, 0); assert.equal(b.log.tells.length, 1);
});
