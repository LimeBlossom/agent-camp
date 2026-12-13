'use strict';

// Card 5365: with the API credit refused, a merge review (pre-merge, post-merge) and a design review run on a
// subscription engine through the same runReview path. Only "no engine at all" skips, and that skip is loud.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
const { routeReview, routedRunReview, runEngineReview, engineReviewOut, ENGINE_REVIEW_MODEL } = loadTs('src/main/reviewRoute.ts');
const { parseReview } = loadTs('src/main/mergeReview.ts');

const CLEAN = 'REVIEW_BEGIN\nNo defects found.\nVerdict: fine.\n```json\n{"findings":[]}\n```\nREVIEW_END';
const BLOCKING = 'REVIEW_BEGIN\n1. src/a.ts:3 crashes on empty input\n```json\n{"findings":[{"severity":"blocking","text":"src/a.ts:3 crashes on empty input"}]}\n```\nREVIEW_END';

function setup({ refusal = 'reserved', engine = 'claude-cli', engineOut = { ok: true, stdout: CLEAN } } = {}) {
  const logs = [], credit = [], viaEngine = [], boss = [];
  let stored = {};
  const r = new MergeReviewer({
    repos: () => ['/repo/camp'],
    enabled: () => true,
    now: () => Date.parse('2026-12-12T12:00:00Z'),
    git: (cwd, args) => {
      if (args[0] === 'merge-base') throw Object.assign(new Error('not an ancestor'), { status: 1 });
      if (args[0] === 'diff' && args.includes('--name-only')) return 'src/a.ts\0';
      return args[0] === 'rev-parse' ? 'aaa111' : 'diff of ' + args.join(' ');
    },
    runReview: async (job) => { credit.push(job); return { ok: false, stdout: 'refused' }; },
    creditRefusal: () => refusal,
    fallback: { engine: () => engine, run: async (job, name) => { viaEngine.push({ job, name }); return engineOut; } },
    notifyBoss: (s, b) => boss.push({ s, b }),
    postResult: () => {},
    verdicts: () => ({}),
    publishFindings: () => {},
    log: (e) => logs.push(e),
    loadState: () => stored,
    saveState: (s) => { stored = JSON.parse(JSON.stringify(s)); },
  });
  return { r, logs, credit, viaEngine, boss, state: () => stored };
}

test('pre-merge review with the credit refused runs on the fallback engine and judges the branch', async () => {
  const { r, credit, viaEngine, logs } = setup();
  const rev = await r.reviewBranch({ repo: '/repo/camp', branch: 'w/b', head: 'bbb222', base: 'lime/local' });
  assert.equal(credit.length, 0);
  assert.equal(viaEngine.length, 1);
  assert.equal(viaEngine[0].name, 'claude-cli');
  assert.equal(rev.ok, true);
  assert.equal(rev.skipped, undefined);
  assert.ok(!logs.some((e) => e.kind === 'merge-review-skipped'));
  assert.ok(logs.some((e) => e.kind === 'merge-review' && e.engine === 'claude-cli'));
});

test('a blocking finding from the fallback engine blocks the pre-merge review', async () => {
  const { r } = setup({ engineOut: { ok: true, stdout: BLOCKING } });
  const rev = await r.reviewBranch({ repo: '/repo/camp', branch: 'w/b', head: 'bbb222', base: 'lime/local' });
  assert.equal(rev.blocking.length, 1);
});

test('a failed fallback run is an infra failure and never retires the reviewer as a billing error', async () => {
  const { r, state, boss } = setup({ engineOut: { ok: false, stdout: 'Credit balance is too low (billing)' } });
  const rev = await r.reviewBranch({ repo: '/repo/camp', branch: 'w/b', head: 'bbb222', base: 'lime/local' });
  assert.equal(rev.ok, false);
  assert.equal(rev.infra, true);
  assert.equal(state().retired, undefined);
  assert.equal(boss.length, 0);
});

test('post-merge review with the credit refused runs on the fallback engine', async () => {
  const { r, credit, viaEngine, logs } = setup();
  await r.onMerged({ repo: '/repo/camp', branch: 'b', target: 'lime/local', head: 'ccc333' });
  assert.equal(credit.length, 0);
  assert.equal(viaEngine.length, 1);
  assert.ok(logs.some((e) => e.kind === 'merge-review' && e.ok === true && e.engine === 'claude-cli'));
});

test('no engine: pre-merge skips, and the skip says why and is loud', async () => {
  const { r, credit, viaEngine, logs } = setup({ engine: null });
  const rev = await r.reviewBranch({ repo: '/repo/camp', branch: 'w/b', head: 'bbb222', base: 'lime/local' });
  assert.equal(credit.length + viaEngine.length, 0);
  assert.equal(rev.skipped, true);
  assert.equal(rev.skipReason, 'no-credit-no-engine');
  const row = logs.find((e) => e.kind === 'merge-review-skipped');
  assert.equal(row.reason, 'no-credit-no-engine');
  assert.equal(row.level, 'error');
});

test('no engine: post-merge logs the same loud skip', async () => {
  const { r, logs, viaEngine } = setup({ engine: null });
  await r.onMerged({ repo: '/repo/camp', branch: 'b', target: 'lime/local', head: 'ccc333' });
  assert.equal(viaEngine.length, 0);
  assert.ok(logs.some((e) => e.kind === 'merge-review-skipped' && e.reason === 'no-credit-no-engine' && e.level === 'error'));
});

test('credit available: the credit path runs and the engine is not used', async () => {
  const { r, credit, viaEngine } = setup({ refusal: null });
  await r.reviewBranch({ repo: '/repo/camp', branch: 'w/b', head: 'bbb222', base: 'lime/local' });
  assert.equal(credit.length, 1);
  assert.equal(viaEngine.length, 0);
});

test('routeReview: credit when not refused and a key exists, engine when refused or keyless, none without one', () => {
  assert.deepEqual(routeReview({ refusal: null, hasKey: true, engine: 'claude-cli' }), { via: 'credit' });
  assert.deepEqual(routeReview({ refusal: 'reserved', hasKey: true, engine: 'claude-cli' }), { via: 'engine', engine: 'claude-cli' });
  assert.deepEqual(routeReview({ refusal: null, hasKey: false, engine: 'claude-cli' }), { via: 'engine', engine: 'claude-cli' });
  const none = routeReview({ refusal: 'reserved', hasKey: true, engine: null });
  assert.equal(none.via, 'none');
  assert.match(none.reason, /reserved/);
});

test('design review path: a refused credit runs the design prompt on the engine', async () => {
  const logs = [], seen = [];
  const run = routedRunReview({
    refusal: () => 'exhausted', hasKey: () => true, engine: () => 'claude-cli',
    runCredit: async () => { throw new Error('credit path must not run'); },
    runEngine: async (job, name) => { seen.push({ job, name }); return { ok: true, stdout: CLEAN }; },
    log: (e) => logs.push(e),
  });
  const out = await run({ cardId: 'c1', prompt: 'P', brief: 'B', rows: [] });
  assert.equal(out.ok, true);
  assert.equal(seen[0].name, 'claude-cli');
  assert.equal(seen[0].job.prompt, 'P');
});

test('design review path: no engine fails with the reason and logs it loudly', async () => {
  const logs = [];
  const run = routedRunReview({
    refusal: () => 'exhausted', hasKey: () => true, engine: () => null,
    runCredit: async () => { throw new Error('no'); }, runEngine: async () => { throw new Error('no'); },
    log: (e) => logs.push(e),
  });
  const out = await run({ cardId: 'c1', prompt: 'P', brief: 'B', rows: [] });
  assert.equal(out.ok, false);
  assert.match(out.stdout, /exhausted/);
  assert.ok(logs.some((e) => e.level === 'error' && e.reason === 'no-credit-no-engine'));
});

test('engineReviewOut wraps the engine prose in the REVIEW markers parseReview reads', () => {
  const { parseReview } = loadTs('src/main/mergeReview.ts');
  const o = engineReviewOut('1. src/a.ts:3 breaks\n```json\n{"findings":[{"severity":"blocking","text":"src/a.ts:3 breaks"}]}\n```', true);
  assert.equal(o.ok, true);
  assert.equal(parseReview(o.stdout).findings, 1);
});

test('runEngineReview runs the claude CLI read-only in the tree and returns its result text', async () => {
  const calls = [];
  const out = await runEngineReview({
    prompt: 'review it', cwd: '/tmp/tree',
    run: async (argv, cwd) => { calls.push({ argv, cwd }); return { code: 0, stdout: JSON.stringify({ result: '1. a.ts:1 bug', is_error: false }) }; },
  });
  assert.equal(calls[0].cwd, '/tmp/tree');
  assert.ok(calls[0].argv.args.includes('--disallowedTools'));
  assert.ok(/Edit/.test(calls[0].argv.args[calls[0].argv.args.indexOf('--disallowedTools') + 1]));
  assert.equal(out.ok, true);
  assert.match(out.stdout, /REVIEW_BEGIN\n1\. a\.ts:1 bug\nREVIEW_END/);
});

test('runEngineReview pins the review model and carries the CLI cost and turns to parseReview', async () => {
  const calls = [];
  const out = await runEngineReview({
    prompt: 'review it', cwd: '/tmp/tree',
    run: async (argv) => { calls.push(argv); return { code: 0, stdout: JSON.stringify({ result: '```json\n[{"file":"a.ts","line":1,"issue":"bug"}]\n```', is_error: false, total_cost_usd: 0.42, num_turns: 7 }) }; },
  });
  const args = calls[0].args;
  assert.equal(args[args.indexOf('--model') + 1], ENGINE_REVIEW_MODEL);
  assert.equal(ENGINE_REVIEW_MODEL, 'sonnet');
  const p = parseReview(out.stdout);
  assert.equal(p.costUsd, 0.42);
  assert.equal(p.turns, 7);
  assert.equal(p.findings, 1);
});

test('runEngineReview: a non-zero exit or empty result is a failed run', async () => {
  const bad = await runEngineReview({ prompt: 'p', cwd: '/t', run: async () => ({ code: 1, stdout: '' }) });
  assert.equal(bad.ok, false);
  const empty = await runEngineReview({ prompt: 'p', cwd: '/t', run: async () => ({ code: 0, stdout: JSON.stringify({ result: '' }) }) });
  assert.equal(empty.ok, false);
});
