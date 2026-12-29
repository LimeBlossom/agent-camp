'use strict';

// Card 2441, the pieces under the routing: who the reviewer is and what its typed report must carry (shared with
// card 2446), the merge-review credits job charged to the reviewer in cost-ledger.jsonl, the close gate that takes
// merge-review verdicts only from the reviewer, and the Boss's protocol text without the close-out review duties.

require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

// Loaded inside the tests that use it, so a missing module fails those tests and not the whole file.
const reviewReport = () => loadTs('src/shared/reviewReport.ts');
const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { patchCard } = loadTs('src/main/campTools.ts');

const REVIEWER = 'sprig';
const ID = 'task-20261208210014-rv2441u';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const tmp = (t, prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => rmTree(d)); return d; };

// ---- one place decides the reviewer and the report shape -------------------

test('reviewerIdOf picks the registry agent whose role is Code Reviewer, skipping archived ones', () => {
  const agents = [
    { id: 'god', role: 'orchestrator (boss)', isGod: true },
    { id: 'old-rev', role: 'Code Reviewer', archived: true },
    { id: 'w1', role: 'worker' },
    { id: REVIEWER, role: 'Code Reviewer' },
  ];
  const { reviewerIdOf } = reviewReport();
  assert.equal(reviewerIdOf(agents), REVIEWER);
  assert.equal(reviewerIdOf(agents.filter((a) => a.id !== REVIEWER)), undefined, 'no live reviewer: undefined, never a fallback to the Boss');
});

test('reviewReportError accepts a full accept and a send_back with fixes, and names what a bad report misses', () => {
  const { reviewReportError } = reviewReport();
  const accept = { card: ID, head: 'a'.repeat(40), verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'x' }, { step: 2, evidence: 'y' }], leftovers: [], tokens: TOKENS };
  assert.equal(reviewReportError(accept, { steps: 2 }), undefined);
  const { tokens: _t, ...noTokens } = accept;
  assert.match(String(reviewReportError(noTokens, { steps: 2 })), /tokens/, 'an accept with no tokens is refused');
  assert.equal(reviewReportError({ ...accept, needs_boss: { reason: 'scope question' } }, { steps: 2 }), undefined);
  assert.match(String(reviewReportError({ ...accept, coverage: [{ step: 1, evidence: 'x' }] }, { steps: 2 })), /step 2|coverage/);
  const back = { ...accept, verdict: 'send_back', coverage: [], fixes: [{ where: 'a.ts:1', scenario: 's', expected: 'e' }], escalate: { reason: 'r' } };
  assert.equal(reviewReportError(back, { steps: 2 }), undefined);
  assert.equal(reviewReportError({ ...back, noCodeChange: true }, { steps: 2 }), undefined);
  assert.match(String(reviewReportError({ ...back, noCodeChange: 'yes' }, { steps: 2 })), /noCodeChange/);
  assert.match(String(reviewReportError({ ...accept, noCodeChange: true }, { steps: 2 })), /noCodeChange/, 'only a send_back asks for anything');
  assert.match(String(reviewReportError({ ...back, fixes: [] }, { steps: 2 })), /fix/);
  assert.match(String(reviewReportError({ ...back, escalate: undefined }, { steps: 2 })), /escalate/);
  assert.match(String(reviewReportError({ ...accept, verdict: 'maybe' }, { steps: 2 })), /verdict/);
  assert.match(String(reviewReportError({ ...accept, head: undefined, card: undefined }, { steps: 2 })), /card.*head|head.*card/);
  assert.match(String(reviewReportError({ ...accept, needs_boss: { reason: '' } }, { steps: 2 })), /needs_boss/);
  assert.equal(reviewReportError({ ...accept, tokens: TOKENS }, { steps: 2 }), undefined);
  assert.match(String(reviewReportError({ ...accept, tokens: { ...TOKENS, net: 'cheaper' } }, { steps: 2 })), /review\.tokens\.net/);
  assert.match(String(reviewReportError({ ...accept, tokens: 'net: same' }, { steps: 2 })), /review\.tokens/);
});

// ---- step 6: the merge-review credits job in cost-ledger.jsonl -------------

// The merge-review credits job as index.ts runs it: merge-review.mjs prints one CREDITS_USAGE line.
async function runMergeReviewJob(home, hiveDir, jobId, opts) {
  const logs = [];
  const broker = new CreditsJobBroker({
    hiveRoot: () => hiveDir, agent: () => null, allowed: () => false, getKey: () => 'sk-ant-test-key',
    notify: () => {}, log: (e) => logs.push(e), resultsRoot: () => path.join(home, 'results'),
    parentEnv: () => ({ PATH: process.env.PATH }),
  });
  const script = path.join(home, 'merge-review.mjs');
  const usage = { route: 'agent-sdk-merge-review', model: 'claude-sonnet-5-6', num_turns: 6, input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 9000, cache_creation_input_tokens: 800, cost_usd: 0.07 };
  fs.writeFileSync(script, 'console.log(' + JSON.stringify('CREDITS_USAGE ' + JSON.stringify(usage)) + ');\n');
  const r = await broker.runCamp(script, [], 30, jobId, opts);
  assert.equal(r.ok, true, r.stdout);
  const ledgerFile = path.join(hiveDir, 'cost-ledger.jsonl');
  assert.ok(fs.existsSync(ledgerFile), 'cost-ledger.jsonl written');
  const rows = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.session_id === jobId);
  return { logs, rows };
}

test('T1: a merge-review credits job writes one cost-ledger row under the reviewer\'s id, with its card', async (t) => {
  const home = tmp(t, 'rv2441-ledger-');
  const hive = path.join(home, 'hive');
  fs.mkdirSync(hive, { recursive: true });
  const jobId = 'merge-review-abc123456';
  const { logs, rows } = await runMergeReviewJob(home, hive, jobId, { kind: 'merge-review', agentId: REVIEWER, cardId: ID });
  assert.ok(logs.some((e) => e.kind === 'credits-usage' && e.agentId === REVIEWER && e.jobId === jobId), 'log.jsonl row under the reviewer id');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent_id, REVIEWER);
  assert.equal(rows[0].card, ID);
  assert.equal(rows[0].model, 'claude-sonnet-5-6');
  assert.equal(rows[0].usd, 0.07);
  assert.equal(rows[0].input, 1200);
  assert.equal(rows[0].output, 340);
  assert.equal(rows[0].cache_read, 9000);
  assert.equal(rows[0].cache_creation, 800);
});

test('T24: the run options index.ts gives the merge-review job charge it to the registered reviewer in cost-ledger.jsonl', async (t) => {
  const home = tmp(t, 'rv2441-wiring-');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: REVIEWER, name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  const opts = hive.mergeReviewRunOptions(ID);
  assert.deepEqual(opts, { kind: 'merge-review', agentId: REVIEWER, cardId: ID });
  const jobId = 'merge-review-def456789';
  const { rows } = await runMergeReviewJob(home, hive.root(), jobId, opts);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent_id, REVIEWER, 'the merge review is the reviewer\'s expense');
  assert.equal(rows[0].card, ID);
  hive.setArchived(REVIEWER, true, { caller: 'card-close', reason: 'test fixture' });
  assert.equal(hive.mergeReviewRunOptions(ID).agentId, 'camp', 'with no live reviewer the job stays Camp\'s');
});

test('a done looks up its wake cards once: the review route and the done loop share one memoised answer', async (t) => {
  const home = tmp(t, 'rv2441-wake-');
  const hive = new HiveManager(() => home);
  let calls = 0;
  hive.setWakeCardsOf(() => { calls++; return [ID]; });
  const msg = { from: 'w1', to: 'boss', act: 'done', subject: ID + ' done', body: 'b' };
  const first = hive.wakeCardsForDone('w1', msg, 1);
  const second = hive.wakeCardsForDone('w1', msg, 2);
  assert.equal(calls, 1, 'the wake lookup runs once per done');
  assert.equal(second, first);
  assert.deepEqual([...first], [ID]);
});

// ---- step 2/8: merge-review verdicts come from the reviewer ----------------

const git = (repo, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-C', repo, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

async function verdictFloor(t, card) {
  const root = tmp(t, 'rv2441-verdicts-');
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'lime/local');
  stageCampSuite(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'landed.txt'), 'landed\n');
  git(repo, 'add', 'landed.txt');
  git(repo, 'commit', '-qm', 'landed');
  const landed = git(repo, 'rev-parse', 'HEAD');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: REVIEWER, name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  const finding = landed.slice(0, 9) + '#1';
  fs.writeFileSync(path.join(home, 'hive', 'merge-review-scorecard.json'), JSON.stringify([{ id: finding, head: landed, repo, text: 'a finding' }]));
  hive.writeTasks([{
    id: ID, title: 'Landed', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', tokens: TOKENS, dependsOn: [],
    createdAt: '2026-12-05T13:00:00.000Z', brief: 'Merged.\n# tests 3\n# pass 3\n# fail 0', notes: 'awaiting boss merge',
    merges: [{ sha: landed, repo, target: 'lime/local' }], ...card(finding),
  }]);
  const close = (extra = {}) => {
    const sent = patchCard({ hiveRoot: path.join(home, 'hive'), id: ID, status: 'done', tokens: TOKENS, outboxDir: path.join(home, 'hive', 'agents', 'god', 'outbox'), ...extra });
    hive.routeOnce();
    return sent;
  };
  return { hive, finding, close, card: () => hive.readLedger().find((c) => c.id === ID) };
}

test('T21: a close with merge-review findings is refused when the Boss supplies the verdicts', async (t) => {
  const f = await verdictFloor(t, () => ({}));
  f.close({ reviewVerdicts: { [f.finding]: 'false' } });
  assert.notEqual(f.card().status, 'done', 'Boss-set verdicts do not satisfy the close');
});

test('T21b: verdicts stored on the card without the reviewer as their setter do not satisfy the close', async (t) => {
  const f = await verdictFloor(t, (finding) => ({ reviewVerdicts: { [finding]: 'false' } }));
  f.close();
  assert.notEqual(f.card().status, 'done');
});

test('T21c: verdicts the reviewer set let the close through', async (t) => {
  const f = await verdictFloor(t, (finding) => ({ reviewVerdicts: { [finding]: 'false' }, reviewVerdictsBy: REVIEWER }));
  f.close();
  assert.equal(f.card().status, 'done');
});

// ---- step 7: the Boss's text ------------------------------------------------

test('T25: the Boss prompt and PROTOCOL-BOSS.md drop the Coverage, verdict and Tokens close duties and list the exceptions', async (t) => {
  const home = tmp(t, 'rv2441-boss-');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const root = path.join(home, 'hive');
  const prompt = hive.injectedPrompt({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true }, path.join(root, 'agents', 'god'), root, false, false, undefined, '');
  const proto = fs.readFileSync(path.join(root, 'PROTOCOL-BOSS.md'), 'utf8');
  for (const [name, text] of [['prompt', prompt], ['PROTOCOL-BOSS.md', proto]]) {
    assert.doesNotMatch(text, /list each numbered Work step of its original proposal/, name + ': no Coverage map duty');
    assert.doesNotMatch(text, /closing patch also carries reviewVerdicts/, name + ': no verdict duty');
    assert.doesNotMatch(text, /PokeCamp token review/, name + ': no Tokens line duty');
    assert.match(text, /needs_boss/, name + ': names the reviewer exception');
    assert.match(text, /third send-back/, name + ': names the third send-back exception');
  }
});
