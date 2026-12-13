'use strict';

// Card 1480: an SDK review that exits 0 with an is_error "Credit balance is too low" reply is a credit refusal.
// It is recorded on the ledger, re-run once on the subscription engine (merge and design review), and later
// reviews route straight to the engine.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
const { routedRunReview } = loadTs('src/main/reviewRoute.ts');

const CLEAN = 'REVIEW_BEGIN\nVerdict: fine.\n```json\n[]\n```\nREVIEW_END';
const CREDIT_REPLY = 'REVIEW_BEGIN\nCredit balance is too low\nREVIEW_END\nCREDITS_USAGE '
  + JSON.stringify({ route: 'agent-sdk-merge-review', subtype: 'success', is_error: true, cost_usd: 0 });
const PROSE_QUOTE = 'REVIEW_BEGIN\n1. src/a.ts:3 the message "Credit balance is too low" is swallowed\nREVIEW_END\nCREDITS_USAGE '
  + JSON.stringify({ route: 'agent-sdk-merge-review', subtype: 'success', is_error: false, cost_usd: 0.1 });

function broker(t, script) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-1480-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const exhausted = [];
  const b = new CreditsJobBroker({
    hiveRoot: () => path.join(home, 'hive'), agent: () => null, allowed: () => false, getKey: () => 'sk-ant-test-0123456789',
    notify: () => {}, log: () => {}, home: () => home,
    ledger: () => ({ refusal: () => null, record: () => {}, exhaust: (d) => exhausted.push(d) }),
  });
  const file = path.join(home, 's.mjs');
  fs.writeFileSync(file, 'console.log(' + JSON.stringify(script) + ');');
  return { b, file, exhausted };
}

test('runCamp: an exit-0 is_error credit reply exhausts the ledger and is flagged creditRefused', async (t) => {
  const s = broker(t, CREDIT_REPLY);
  const r = await s.b.runCamp(s.file, [], 30, 'mr1', { kind: 'merge-review' });
  assert.equal(r.ok, false);
  assert.equal(r.creditRefused, true);
  assert.equal(s.exhausted.length, 1);
});

test('runCamp: review prose that quotes the billing text is not a credit refusal', async (t) => {
  const s = broker(t, PROSE_QUOTE);
  const r = await s.b.runCamp(s.file, [], 30, 'mr2', { kind: 'merge-review' });
  assert.equal(r.ok, true);
  assert.ok(!r.creditRefused);
  assert.equal(s.exhausted.length, 0);
});

test('design review: a credit-refused SDK reply re-runs once on the engine', async () => {
  const seen = [], logs = [];
  const run = routedRunReview({
    refusal: () => null, hasKey: () => true, engine: () => 'claude-cli',
    runCredit: async () => ({ ok: false, stdout: CREDIT_REPLY, creditRefused: true }),
    runEngine: async (job, name) => { seen.push(name); return { ok: true, stdout: CLEAN }; },
    log: (e) => logs.push(e),
  });
  const out = await run({ cardId: 'c1', prompt: 'P', brief: 'B', rows: [] });
  assert.deepEqual(seen, ['claude-cli']);
  assert.equal(out.ok, true);
  assert.equal(out.stdout, CLEAN);
});

test('design review: a credit-refused reply with no engine is returned as is', async () => {
  const run = routedRunReview({
    refusal: () => null, hasKey: () => true, engine: () => null,
    runCredit: async () => ({ ok: false, stdout: CREDIT_REPLY, creditRefused: true }),
    runEngine: async () => { throw new Error('no engine'); }, log: () => {},
  });
  const out = await run({ cardId: 'c1', prompt: 'P', brief: 'B', rows: [] });
  assert.equal(out.ok, false);
});

test('merge review: a credit-refused SDK reply re-runs once on the fallback engine', async () => {
  const credit = [], viaEngine = [];
  let stored = {};
  const r = new MergeReviewer({
    repos: () => ['/repo/camp'], enabled: () => true, now: () => Date.parse('2026-12-12T12:00:00Z'),
    git: (cwd, args) => {
      if (args[0] === 'merge-base') throw Object.assign(new Error('x'), { status: 1 });
      if (args[0] === 'diff' && args.includes('--name-only')) return 'src/a.ts\0';
      return args[0] === 'rev-parse' ? 'aaa111' : 'diff of ' + args.join(' ');
    },
    runReview: async (job) => { credit.push(job); return { ok: false, stdout: CREDIT_REPLY, creditRefused: true }; },
    creditRefusal: () => null,
    fallback: { engine: () => 'claude-cli', run: async (job, name) => { viaEngine.push(name); return { ok: true, stdout: CLEAN }; } },
    notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
    loadState: () => stored, saveState: (s) => { stored = JSON.parse(JSON.stringify(s)); },
  });
  const rev = await r.reviewBranch({ repo: '/repo/camp', branch: 'w/b', head: 'bbb222', base: 'lime/local' });
  assert.equal(credit.length, 1);
  assert.deepEqual(viaEngine, ['claude-cli']);
  assert.equal(rev.ok, true);
});

const THROWN_REPLY = CREDIT_REPLY + '\nCREDITS_USAGE ' + JSON.stringify({ route: 'agent-sdk-merge-review', error: 'Claude Code returned an error result: Credit balance is too low' });

test('runCamp: the real merge-review.mjs shape (is_error reply then a thrown billing error, exit 1) is a credit refusal', async (t) => {
  const s = broker(t, THROWN_REPLY);
  fs.writeFileSync(s.file, 'console.log(' + JSON.stringify(THROWN_REPLY) + '); process.exit(1);');
  const r = await s.b.runCamp(s.file, [], 30, 'design-review-x', { kind: 'merge-review' });
  assert.equal(r.creditRefused, true);
  assert.equal(r.ok, false);
});

