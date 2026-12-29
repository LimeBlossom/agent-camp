'use strict';

// Merge review: after a Camp/WWR merge, a read-only credits review runs on the promo credit,
// findings go to the Boss, and results are tallied. Lime kept the reviews past the promo credit (2026-12-08).

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { archiveMergeReviewFiles } = loadTs('src/main/mergeReviewArchive.ts');

const { MergeReviewer, MERGE_REVIEW_REPORT_DATES, MERGE_REVIEW_CARD } = loadTs('src/main/mergeReview.ts');

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-02T00:00:00Z');

function review(findings, cost = 0.07) {
  const text = findings.map((f, i) => `${i + 1}. ${f}`).join('\n') || 'No defects found.';
  const block = '```json\n' + JSON.stringify({ findings: findings.map((f) => ({ severity: 'blocking', text: f })) }) + '\n```';
  return `TOOL Read {}\nREVIEW_BEGIN\n${text}\n${block}\nREVIEW_END\nCREDITS_USAGE ${JSON.stringify({ route: 'agent-sdk-review', cost_usd: cost, num_turns: 4 })}\n`;
}

function setup(over = {}) {
  const sent = [], logs = [], jobs = [], results = [];
  let now = T0, stored = {}, verdicts = {}, published = [], credit;
  const r = new MergeReviewer({
    repos: () => ['/repo/camp', '/repo/wwr'],
    enabled: () => true,
    now: () => now,
    git: (cwd, args) => {
      if (args[0] === 'merge-base') throw Object.assign(new Error('not an ancestor'), { status: 1 });
      if (args[0] === 'diff' && args.includes('--name-only')) return 'src/a.ts\0test/a.test.ts\0';
      return args[0] === 'rev-parse' ? 'aaa111' : `diff of ${args.join(' ')}`;
    },
    runReview: async (job) => { jobs.push(job); return { ok: true, stdout: review(['a.ts:1 breaks']) }; },
    notifyBoss: (subject, body) => sent.push({ subject, body }),
    postResult: (text) => results.push(text),
    verdicts: () => verdicts,
    publishFindings: (f) => { published = f; },
    creditLeft: () => credit,
    log: (e) => logs.push(e),
    loadState: () => stored,
    saveState: (s) => { stored = JSON.parse(JSON.stringify(s)); },
    ...over,
  });
  return { r, sent, logs, jobs, results, setVerdicts: (v) => { verdicts = v; }, setCredit: (c) => { credit = c; }, published: () => published, at: (ms) => { now = ms; }, state: () => stored };
}

const merged = (head = 'bbb222', repo = '/repo/camp', before) => ({ repo, branch: 'b', target: 'lime/local', head, ...(before ? { before } : {}) });

test('merge review archives extant changed paths literally in one batch', () => {
  const calls = [];
  const changedFiles = ['src/[id].tsx', 'src/a*b.ts', 'deleted.ts'];
  const result = archiveMergeReviewFiles({
    repo: '/repo', base: 'base', head: 'head', changedFiles, dest: '/tmp/tree',
    runGit: (args, options) => { calls.push({ kind: 'git', args, options }); return Buffer.from('src/[id].tsx\0src/a*b.ts\0'); },
    runArchive: (args, options) => calls.push({ kind: 'archive', args, options })
  });
  assert.deepEqual(result, { archivedFiles: ['src/[id].tsx', 'src/a*b.ts'] });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ['diff', '--name-only', '-z', '--diff-filter=d', 'base', 'head', '--']);
  assert.deepEqual(calls[1].args, ['archive', '--format=tar', 'head', '--', 'src/[id].tsx', 'src/a*b.ts']);
  assert.equal(calls[1].options.env.GIT_LITERAL_PATHSPECS, '1');
  assert.equal(calls[1].options.cwd, '/repo');
  assert.equal(calls[1].options.dest, '/tmp/tree');
});

test('merge review splits large path lists into bounded archive batches', () => {
  const paths = [`${'a'.repeat(20_000)}.ts`, `${'b'.repeat(20_000)}.ts`];
  const batches = [];
  archiveMergeReviewFiles({
    repo: '/repo', base: 'base', head: 'head', changedFiles: paths, dest: '/tmp/tree',
    runGit: () => Buffer.from(`${paths.join('\0')}\0`),
    runArchive: (args) => batches.push(args.slice(4))
  });
  assert.equal(batches.length, 2);
  assert.ok(batches.every((batch) => batch.reduce((sum, path) => sum + Buffer.byteLength(path) + 1, 0) <= 32 * 1024));
});

test('merge review skips the archive process when no changed files exist at head', () => {
  const calls = [];
  const result = archiveMergeReviewFiles({ repo: '/repo', base: 'base', head: 'head', changedFiles: ['deleted.ts'], dest: '/tmp/tree', runGit: (...args) => { calls.push(args); return Buffer.from(''); }, runArchive: () => assert.fail('empty file set must skip archive') });
  assert.deepEqual(result, { archivedFiles: [] });
  assert.equal(calls.length, 1);
});

test('merge review propagates name-only query failures before creating an archive', () => {
  let calls = 0;
  assert.throws(() => archiveMergeReviewFiles({ repo: '/repo', base: 'base', head: 'head', changedFiles: ['a.ts'], dest: '/tmp/tree', runGit: () => { calls++; throw new Error('diff failed'); }, runArchive: () => assert.fail('query failure must skip archive') }), /diff failed/);
  assert.equal(calls, 1);
});

test('a merge into a watched repo runs one review and mails the findings to the Boss', async () => {
  const s = setup();
  await s.r.onMerged(merged());
  assert.equal(s.jobs.length, 1);
  assert.equal(s.jobs[0].head, 'bbb222');
  assert.deepEqual(s.jobs[0].changedFiles, ['src/a.ts', 'test/a.test.ts']);
  assert.match(s.jobs[0].diff, /diff of/);
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].subject, /merge review/i);
  assert.match(s.sent[0].body, /a\.ts:1 breaks/);
  assert.ok(s.logs.some((e) => e.kind === 'merge-review' && e.findings === 1 && e.costUsd === 0.07));
});

test('the findings mail names the reviewer\'s review_verdict tool, not the repo script it cannot reach (card lowug8)', async () => {
  const s = setup();
  await s.r.onMerged(merged());
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].body, /review_verdict/);
  assert.doesNotMatch(s.sent[0].body, /merge-review-score\.cjs/);
});

test('an unwatched repo and a disabled switch skip the review; the old promo expiry date does not', async () => {
  const a = setup(); await a.r.onMerged(merged('c', '/repo/other')); assert.equal(a.jobs.length, 0);
  const b = setup({ enabled: () => false }); await b.r.onMerged(merged()); assert.equal(b.jobs.length, 0);
  const c = setup(); c.at(Date.parse('2026-12-12') + DAY); await c.r.onMerged(merged()); assert.equal(c.jobs.length, 1);
});

test('the review range is exactly the old target head to the new head of that merge', async () => {
  const gits = [];
  const s = setup({ git: (cwd, args) => { gits.push(args.join(' ')); return args[0] === 'diff' && args.includes('--name-only') ? 'src/a.ts\0' : `diff of ${args.join(' ')}`; } });
  await s.r.onMerged(merged('727f01872', '/repo/camp', '991846467'));
  assert.equal(s.jobs[0].base, '991846467');
  assert.ok(gits.includes('diff --name-only -z 991846467..727f01872'));
  assert.ok(gits.includes('diff --src-prefix=a/ --dst-prefix=b/ 991846467..727f01872'), 'prefixes pinned (card 2200)');
});

test('back-to-back merges each review their own range, not the last reviewed tip', async () => {
  const s = setup();
  await s.r.onMerged(merged('991846467', '/repo/camp', '0000aaaa'));
  await s.r.onMerged(merged('727f01872', '/repo/camp', '991846467'));
  assert.equal(s.jobs.length, 2);
  assert.equal(s.jobs[0].base, '0000aaaa');
  assert.equal(s.jobs[1].base, '991846467');
  assert.equal(s.jobs[1].head, '727f01872');
});

test('a merge without a recorded old target head reviews head~1, not the last reviewed tip', async () => {
  const s = setup();
  await s.r.onMerged(merged('h1'));
  await s.r.onMerged(merged('h2'));
  assert.equal(s.jobs[1].base, 'h2~1');
});

test('a billing error retires the reviews and tells the Boss once', async () => {
  const s = setup({ runReview: async () => ({ ok: false, stdout: 'CREDITS_USAGE {"error":"billing_error: credit balance is too low"}' }) });
  await s.r.onMerged(merged('h1'));
  await s.r.onMerged(merged('h2'));
  assert.equal(s.sent.filter((m) => /retired/i.test(m.subject)).length, 1);
  assert.equal(s.state().retired.includes('billing'), true);
});

test('a review that cannot run (billing error, 0 turns) is no verdict: nothing stored as failed, not retired, and a later run is judged', async () => {
  let n = 0;
  const s = setup({ runReview: async () => (n++ === 0 ? { ok: false, stdout: 'CREDITS_USAGE {"error":"billing_error: credit balance is too low"}' } : { ok: true, stdout: review([]) }) });
  const o = { repo: '/repo/camp', branch: 'b', head: 'h9' };
  const first = await s.r.reviewBranch(o);
  assert.equal(first.infra, 'credit exhausted');
  assert.deepEqual(s.r.reviewStatus('/repo/camp', 'h9'), { state: 'infra', reason: 'credit exhausted' });
  assert.equal(s.state().reviews, undefined, 'no failed run is recorded');
  assert.equal(s.state().retired, undefined, 'pre-merge reviews are not retired');
  await s.r.reviewBranch(o);
  assert.equal(s.r.reviewStatus('/repo/camp', 'h9').state, 'clean');
});

test('a run Camp refused (ledger spent) reads as unrunnable, not failed', async () => {
  const s = setup({ runReview: async () => ({ ok: false, stdout: 'refused: promo credit is spent' }) });
  await s.r.reviewBranch({ repo: '/repo/camp', branch: 'b', head: 'h8' });
  assert.match(s.r.reviewStatus('/repo/camp', 'h8').reason, /refused/);
});

test('a failed run that did start (no refusal, no billing) is still a failed review', async () => {
  const s = setup({ runReview: async () => ({ ok: false, stdout: 'crashed' }) });
  await s.r.reviewBranch({ repo: '/repo/camp', branch: 'b', head: 'h7' });
  assert.equal(s.r.reviewStatus('/repo/camp', 'h7').state, 'failed');
});

test('a successful review whose prose mentions credit balance and billing_error stays ok and does not retire', async () => {
  const s = setup({ runReview: async () => ({ ok: true, stdout: review(['ledger.ts:1 matches billing_error on credit balance text', 'b.ts:2 insufficient_credit path']) }) });
  await s.r.onMerged(merged('ccc333444'));
  assert.equal(s.state().retired, undefined);
  assert.equal(s.published().length, 2);
  assert.equal(s.sent.filter((m) => /retired/i.test(m.subject)).length, 0);
  assert.equal(s.logs.find((e) => e.kind === 'merge-review').ok, true);
});

test('a failed review never throws and mails nothing as findings', async () => {
  const s = setup({ runReview: async () => { throw new Error('boom'); } });
  await s.r.onMerged(merged());
  assert.equal(s.sent.length, 0);
  assert.ok(s.logs.some((e) => e.kind === 'merge-review' && e.ok === false));
});

const at6 = (d) => Date.parse(`${d}T06:00:00Z`);

test('findings are numbered per review and published as unjudged', async () => {
  const s = setup({ runReview: async () => ({ ok: true, stdout: review(['a.ts:1 breaks', 'b.ts:2 leaks']) }) });
  await s.r.onMerged(merged('bbb222333'));
  const f = s.published();
  assert.equal(f.length, 2);
  assert.equal(f[0].id, 'bbb222333#1');
  assert.match(f[1].text, /b\.ts:2 leaks/);
  assert.match(s.sent[0].body, /bbb222333#1/);
});

test('no per-day boss report: reports land on the card Results every 2 days from 12-03 06:00Z', async () => {
  assert.deepEqual(MERGE_REVIEW_REPORT_DATES, ['2026-12-03', '2026-12-05', '2026-12-07', '2026-12-09']);
  const s = setup();
  await s.r.onMerged(merged('h1'));
  s.sent.length = 0;
  s.at(at6('2026-12-02')); await s.r.tickReport(); assert.equal(s.results.length, 0);
  s.at(at6('2026-12-03') + 1000); await s.r.tickReport(); await s.r.tickReport();
  assert.equal(s.results.length, 1);
  s.at(at6('2026-12-04')); await s.r.tickReport(); assert.equal(s.results.length, 1);
  s.at(at6('2026-12-05') + 1000); await s.r.tickReport(); assert.equal(s.results.length, 2);
  assert.equal(s.sent.length, 0);
});

test('a restart after several due dates posts one catch-up report, not a burst', async () => {
  const s = setup();
  await s.r.onMerged(merged('h1'));
  s.at(at6('2026-12-08')); await s.r.tickReport(); await s.r.tickReport();
  assert.equal(s.results.length, 1);
});

test('the report counts findings by verdict, per dollar, and the ones the reviewer of record missed', async () => {
  const s = setup({ runReview: async () => ({ ok: true, stdout: review(['one', 'two', 'three', 'four'], 0.4) }) });
  await s.r.onMerged(merged('h1xxxxxxx'));
  s.setVerdicts({ 'h1xxxxxxx#1': { verdict: 'real', missed: true }, 'h1xxxxxxx#2': { verdict: 'real' }, 'h1xxxxxxx#3': { verdict: 'false' } });
  s.setCredit('$41.20');
  s.at(at6('2026-12-03') + 1);
  await s.r.tickReport();
  const t = s.results[0];
  assert.match(t, /1 review/);
  assert.match(t, /\$0\.40/);
  assert.match(t, /real 2/);
  assert.match(t, /false 1/);
  assert.match(t, /unjudged 1/);
  assert.match(t, /\$0\.20 per real finding/);
  assert.match(t, /missed by the reviewer of record: 1/i);
  assert.match(t, /\$41\.20/);
});

test('a verdict of fixed counts as real work done, and an unknown verdict stays unjudged', async () => {
  const s = setup({ runReview: async () => ({ ok: true, stdout: review(['one', 'two']) }) });
  await s.r.onMerged(merged('h1xxxxxxx'));
  s.setVerdicts({ 'h1xxxxxxx#1': { verdict: 'fixed' }, 'h1xxxxxxx#2': { verdict: 'bogus' } });
  s.at(at6('2026-12-03') + 1);
  await s.r.tickReport();
  assert.match(s.results[0], /fixed 1/);
  assert.match(s.results[0], /unjudged 1/);
});

test('the final report lands on the card Results once after a billing retirement, never as a boss inform', async () => {
  const s = setup();
  await s.r.onMerged(merged('h1'));
  s.state().retired = 'billing error';
  s.sent.length = 0;
  await s.r.tickReport(); await s.r.tickReport();
  assert.equal(s.results.filter((t) => /final/i.test(t)).length, 1);
  assert.equal(s.sent.length, 0);
});

test('the scorecard tool queues a verdict for the harness, lists findings and rejects unknown ids and verdicts', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { run, FINDINGS_FILE, VERDICTS_FILE, REVIEW_VERDICTS_ACT } = require('../tools/merge-review-score.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mrs-'));
  const outbox = path.join(root, 'agent', 'outbox');
  try {
    fs.writeFileSync(path.join(root, FINDINGS_FILE), JSON.stringify([{ id: 'h1#1', text: '1. a.ts:1 breaks' }]));
    const lines = [];
    assert.equal(run(['set', 'h1#1', 'real', '--missed'], root, (l) => lines.push(l), outbox), 0);
    assert.equal(fs.existsSync(path.join(root, VERDICTS_FILE)), false, 'the hive root is not written by a worker');
    const [queued] = fs.readdirSync(outbox);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outbox, queued), 'utf8')).act, REVIEW_VERDICTS_ACT);
    assert.equal(run(['set', 'nope#1', 'real'], root, () => {}, outbox), 1);
    assert.equal(run(['set', 'h1#1', 'maybe'], root, () => {}, outbox), 2);
    fs.writeFileSync(path.join(root, VERDICTS_FILE), JSON.stringify({ 'h1#1': { verdict: 'real', missed: true } }));
    run(['list'], root, (l) => lines.push(l));
    assert.match(lines.join('\n'), /h1#1 {2}\[real, missed by reviewer of record\]/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a second trigger for an already reviewed head makes no model call and no boss mail', async () => {
  const s = setup();
  await s.r.onMerged(merged('bbb222'));
  assert.equal(s.jobs.length, 1);
  const mails = s.sent.length;
  await s.r.onMerged(merged('bbb222'));
  assert.equal(s.jobs.length, 1);
  assert.equal(s.sent.length, mails);
  assert.ok(s.logs.some((e) => e.kind === 'merge-review-skipped' && e.reason === 'already-reviewed' && e.head === 'bbb222'));
});

test('an empty diff makes no model call and no boss mail', async () => {
  const s = setup({ git: () => '' });
  await s.r.onMerged(merged('ccc333'));
  assert.equal(s.jobs.length, 0);
  assert.equal(s.sent.length, 0);
  assert.ok(s.logs.some((e) => e.kind === 'merge-review-skipped' && e.reason === 'empty-diff' && e.head === 'ccc333'));
});

test('A, B, A reviews A once: the older head is never diffed backwards or sent to the model again', async () => {
  const s = setup();
  await s.r.onMerged(merged('aaa111'));
  await s.r.onMerged(merged('bbb222'));
  const calls = s.jobs.length;
  const mails = s.sent.length;
  await s.r.onMerged(merged('aaa111'));
  assert.equal(s.jobs.length, calls);
  assert.equal(s.sent.length, mails);
  assert.ok(s.logs.some((e) => e.kind === 'merge-review-skipped' && e.reason === 'already-reviewed' && e.head === 'aaa111'));
});

test('a throwing git records a failed review with no model call and no boss mail', async () => {
  const s = setup({ git: () => { throw new Error('bad object'); } });
  await s.r.onMerged(merged('ddd444'));
  assert.equal(s.jobs.length, 0);
  assert.equal(s.sent.length, 0);
  assert.equal(s.state().reviews.length, 1);
  assert.equal(s.state().reviews[0].ok, false);
  assert.equal(s.state().totals.failed, 1);
});

// Fake history: bbb222 descends from aaa111, so aaa111 is an ancestor of bbb222.
const notAncestor = () => Object.assign(new Error('not an ancestor'), { status: 1 });
const ancestryGit = (diff) => (cwd, args) => {
  if (args[0] === 'merge-base') { if (args[2] === 'aaa111' && args[3] === 'bbb222') return ''; throw notAncestor(); }
  return diff(args);
};

test('re-delivering an ancestor of the reviewed tip is skipped even after reviews[] forgot it', async () => {
  const s = setup({ git: ancestryGit((a) => `diff of ${a.join(' ')}`) });
  await s.r.onMerged(merged('aaa111'));
  await s.r.onMerged(merged('bbb222'));
  s.state().reviews = [];
  const calls = s.jobs.length, mails = s.sent.length;
  await s.r.onMerged(merged('aaa111'));
  assert.equal(s.jobs.length, calls);
  assert.equal(s.sent.length, mails);
  assert.ok(s.logs.some((e) => e.reason === 'already-reviewed' && e.head === 'aaa111'));
});

test('an older head whose reverse diff is non-empty is skipped by ancestry, not by the diff', async () => {
  const s = setup({ git: ancestryGit((a) => `diff of ${a.join(' ')}`) });
  await s.r.onMerged(merged('aaa111'));
  await s.r.onMerged(merged('bbb222'));
  s.state().reviews = [];
  const calls = s.jobs.length, mails = s.sent.length;
  await s.r.onMerged(merged('aaa111'));
  assert.equal(s.jobs.length, calls);
  assert.equal(s.sent.length, mails);
  assert.ok(s.logs.some((e) => e.kind === 'merge-review-skipped' && e.reason === 'already-reviewed' && e.head === 'aaa111'));
  assert.ok(!s.logs.some((e) => e.reason === 'empty-diff'));
});

test('a git failure other than exit 1 in the ancestry check is logged and the review proceeds', async () => {
  for (const err of [Object.assign(new Error('bad object'), { status: 128 }), new Error('spawn git ENOENT')]) {
    const s = setup({ git: (cwd, args) => { if (args[0] === 'merge-base') throw err; return `diff of ${args.join(' ')}`; } });
    await s.r.onMerged(merged('h1'));
    await s.r.onMerged(merged('h2'));
    assert.equal(s.jobs.length, 2, 'review still runs');
    assert.ok(s.logs.some((e) => e.kind === 'merge-review-ancestry-failed' && e.head === 'h2' && /bad object|ENOENT/.test(e.error)));
  }
});

test('exit 1 from the ancestry check is a plain not-ancestor and logs no failure', async () => {
  const s = setup();
  await s.r.onMerged(merged('h1'));
  await s.r.onMerged(merged('h2'));
  assert.equal(s.jobs.length, 2);
  assert.ok(!s.logs.some((e) => e.kind === 'merge-review-ancestry-failed'));
});

const { reviewAuthorOf } = loadTs('src/main/reviewAuthor.ts');

const cards = [
  { id: 'c1', assignee: 'ag1', difficulty: 'hard', merges: [{ sha: 'bbb222', repo: '/repo/camp', target: 'lime/local' }],
    models: [{ agent: 'ag1', provider: 'claude', model: 'claude-sonnet-5-6', start: 'a', end: 'b' }, { agent: 'ag1', provider: 'claude', model: 'claude-opus-5-5', start: 'c', end: 'd' }, { agent: 'ag1', provider: 'claude', model: 'claude-opus-5-5', start: 'e', end: 'f' }] },
  { id: 'c2', assignee: 'ag2', difficulty: 'easy' },
];

test('reviewAuthorOf finds the card by id, by merged sha, or by branch name', () => {
  const want = { cardId: 'c1', assignee: 'ag1', difficulty: 'hard', model: 'claude-opus-5-5', models: ['claude-sonnet-5-6', 'claude-opus-5-5'] };
  assert.deepEqual(reviewAuthorOf(cards, { head: 'zzz', cardId: 'c1' }), want);
  assert.deepEqual(reviewAuthorOf(cards, { head: 'bbb222' }), want);
  assert.deepEqual(reviewAuthorOf(cards, { head: 'zzz', branch: 'ag1/c1' }), want);
  assert.deepEqual(reviewAuthorOf(cards, { head: 'zzz', branch: 'c2' }), { cardId: 'c2', assignee: 'ag2', difficulty: 'easy' });
  assert.equal(reviewAuthorOf(cards, { head: 'zzz', branch: 'main' }), undefined);
  assert.equal(reviewAuthorOf('junk', { head: 'zzz' }), undefined);
});

test('merge review logs and publishes the author of the merged change', async () => {
  const author = { cardId: 'c1', assignee: 'ag1', difficulty: 'hard', model: 'claude-opus-5-5', models: ['claude-opus-5-5'] };
  const s = setup({ authorOf: (q) => (q.head === 'bbb222' ? author : undefined) });
  await s.r.onMerged(merged('bbb222'));
  const ev = s.logs.find((e) => e.kind === 'merge-review');
  assert.deepEqual({ cardId: ev.cardId, assignee: ev.assignee, model: ev.model, difficulty: ev.difficulty }, { cardId: 'c1', assignee: 'ag1', model: 'claude-opus-5-5', difficulty: 'hard' });
  assert.equal(s.published()[0].author.model, 'claude-opus-5-5');
  const s2 = setup({ authorOf: () => { throw new Error('boom'); } });
  await s2.r.onMerged(merged('ccc333'));
  assert.equal(s2.logs.find((e) => e.kind === 'merge-review').ok, true);
});

test('reviewStatus: false, fixed and real-out-of-scope-with-a-follow-up-card stop blocking; plain real, real with only a card and unjudged still do', async () => {
  const s = setup();
  await s.r.onMerged(merged());
  const id = s.state().findingList[0].id;
  const state = () => s.r.reviewStatus('/repo/camp', 'bbb222').state;
  assert.equal(state(), 'blocking');
  s.setVerdicts({ [id]: { verdict: 'real' } });
  assert.equal(state(), 'blocking', 'a plain real with no card still blocks');
  s.setVerdicts({ [id]: { verdict: 'real', card: '  ' } });
  assert.equal(state(), 'blocking', 'a blank card is no card');
  s.setVerdicts({ [id]: { verdict: 'real', card: 'task-follow-up' } });
  assert.equal(state(), 'blocking', 'an in-scope real finding is fixed on the card (card 2409)');
  s.setVerdicts({ [id]: { verdict: 'real', card: 'task-follow-up', outOfScope: 'lives in another repo' } });
  assert.equal(state(), 'clean', 'real out of scope, tracked on a follow-up card, no longer holds the merge');
  for (const verdict of ['false', 'fixed']) {
    s.setVerdicts({ [id]: { verdict } });
    assert.equal(state(), 'clean', verdict);
  }
});

for (const [name, flags, expected] of [['every blocking finding', [true, true], true], ['only one blocking finding', [true, false], undefined]]) {
  test(`noCodeChange on ${name} is ${expected ? '' : 'not '}carried to the head's review status`, async () => {
    const findings = flags.map((noCodeChange, i) => ({ severity: 'blocking', text: `finding ${i}`, noCodeChange }));
    const stdout = `REVIEW_BEGIN\nfound\n\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\`\nREVIEW_END\n`;
    const s = setup({ runReview: async () => ({ ok: true, stdout }) });
    const out = await s.r.reviewBranch({ repo: '/repo/camp', branch: 'b', head: 'h1' });
    assert.deepEqual(out.blocking.map((f) => f.noCodeChange), flags.map((f) => f || undefined), JSON.stringify(s.logs));
    assert.equal(s.r.reviewStatus('/repo/camp', 'h1').noCodeChange, expected);
  });
}
