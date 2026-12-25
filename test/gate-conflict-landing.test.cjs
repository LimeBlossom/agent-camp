'use strict';

require('../test-support/fixture-identity.cjs');

// A worker done whose branch truly conflicts with its target, through the real done path: the gate resolves the
// conflict, the suite runs on the resolved commits, and the merge lands them (with and without a merge reviewer).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText: hiveLogText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
const { cardBranchIntegrated } = loadTs('src/main/harnessFfMerge.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const TOKEN_REVIEW = 'Tokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.';
const GREEN_TEST = 'node --test test/ok.test.cjs: 1 passed, 0 failed';
const GREEN = { ok: true, line: 'node --test test/*.test.cjs: 1 tests, 0 failed' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 120_000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await sleep(50);
  assert.ok(cond(), 'waitFor timed out before its condition held');
}
const git = (...args) => {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};
const reviewOutput = () => 'REVIEW_BEGIN\nNo defects found.\n```json\n{"findings":[]}\n```\nREVIEW_END\nCREDITS_USAGE {"route":"agent-sdk-review","cost_usd":0.05,"num_turns":3}\n';

async function floor(t, { withReviewer, review = 'VERDICT: {"ok": true, "why": "keeps both"}', resolve } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-conflict-land-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const remote = path.join(tmp, 'remote.git');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  git('init', '-q', '--bare', remote);
  git('-C', repo, 'remote', 'add', 'origin', remote);
  git('-C', repo, 'push', '-q', '-u', 'origin', TARGET);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'src/feature.txt', 'feature work\n');
  commit(wt, 'base.txt', 'branch\n');
  commit(repo, 'base.txt', 'target\n');
  git('-C', repo, 'push', '-q', 'origin', TARGET);
  const original = git('-C', wt, 'rev-parse', 'HEAD');
  const targetBefore = git('-C', repo, 'rev-parse', TARGET);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });
  const agents = [];
  const suites = [];
  const reviews = [];
  hive.gateConflictAgent = async (request) => {
    agents.push(request.role);
    if (request.role === 'resolver') {
      if (resolve) return resolve(request.cwd);
      fs.writeFileSync(path.join(request.cwd, 'base.txt'), 'both\n');
      return { ok: true, text: 'ok' };
    }
    return { ok: true, text: review };
  };
  hive.campSuiteRunner = async (plan) => { suites.push(plan); return GREEN; };
  if (withReviewer) {
    const reviewer = new MergeReviewer({
      repos: () => [repo], enabled: () => true, now: () => Date.parse('2026-12-05T10:00:00Z'),
      git: (cwd, args) => git('-C', cwd, ...args),
      runReview: async (job) => { reviews.push(job); return { ok: true, stdout: reviewOutput() }; },
      notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
      loadState: () => ({}), saveState: () => {}
    });
    hive.setMergeReviewer(reviewer);
    hive.setMergeReviewListener((m) => { void reviewer.onMerged(m); });
  }
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', branch: BRANCH, steps: [{ title: 'work', kind: 'code' }],
    tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [],
    createdAt: '2026-12-05T09:00:00Z', brief: 'x', notes: '', result: ''
  }]);
  const workerDone = () => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', 'done-' + Date.now() + '.json'),
      JSON.stringify({ to: 'boss', act: 'done', subject: 'c done', body: 'Branch: ' + BRANCH + '\n' + GREEN_TEST + '\n' + TOKEN_REVIEW }));
    hive.routeOnce();
  };
  const logText = () => { try { return hiveLogText(hive); } catch { return ''; } };
  const card = () => hive.cardRecord('c');
  const targetHead = () => git('-C', repo, 'rev-parse', TARGET);
  return { hive, repo, wt, scratch, original, targetBefore, agents, suites, reviews, workerDone, logText, card, targetHead };
}

for (const withReviewer of [false, true]) {
  const how = withReviewer ? 'with a merge reviewer' : 'without a merge reviewer';

  test('a conflicting done lands its resolved commits ' + how, async (t) => {
    const f = await floor(t, { withReviewer });
    f.workerDone();
    await waitFor(() => f.targetHead() !== f.targetBefore);
    const landed = f.targetHead();
    assert.equal(git('-C', f.repo, 'show', TARGET + ':base.txt'), 'both');
    assert.equal(git('-C', f.repo, 'show', TARGET + ':src/feature.txt'), 'feature work');
    assert.equal(spawnSync('git', ['-C', f.repo, 'merge-base', '--is-ancestor', f.targetBefore, landed]).status, 0);
    assert.deepEqual(f.agents, ['resolver', 'reviewer']);
    assert.ok(f.suites.every((p) => p.candidate !== f.original), 'the suite ran on the resolved commits only');
    assert.ok(f.suites.some((p) => p.candidate === landed), 'the suite ran on the commit that landed');
    assert.equal(git('-C', f.wt, 'rev-parse', 'HEAD'), f.original, 'the worker checkout is untouched');
    await waitFor(() => (f.card().merges ?? []).length > 0);
    assert.ok((f.card().merges ?? []).some((m) => landed.startsWith(m.sha) || m.sha.startsWith(landed)), JSON.stringify(f.card().merges));
    const records = f.card().gateResolutions;
    assert.equal(records.length, 1);
    assert.equal(records[0].original, f.original);
    assert.equal(records[0].resolved, landed);
    assert.ok(cardBranchIntegrated(f.card(), { repos: { Camp: f.repo } }), 'the card counts as integrated');
    assert.doesNotMatch(f.logText(), /Auto-merge declined|merge-review-held|holdForBoss/);
    if (withReviewer) assert.ok(f.reviews.length >= 1);
  });

  test('a resolved landing removes the worker tree like any other merge ' + how, async (t) => {
    const f = await floor(t, { withReviewer });
    f.hive.approvedMergeDeps = { cleanup: () => true, scratchRoot: f.scratch };
    f.workerDone();
    await waitFor(() => /"kind":"auto-merge-closeout"/.test(f.logText()));
    assert.ok(!fs.existsSync(f.wt), f.logText().split('\n').filter((l) => l.includes('closeout')).join('\n'));
  });

  test('a reviewer that rejects the resolution leaves the target alone and declines the done ' + how, async (t) => {
    const f = await floor(t, { withReviewer, review: 'VERDICT: {"ok": false, "why": "drops the target line"}' });
    f.workerDone();
    await waitFor(() => /"kind":"gate-conflict-failed"/.test(f.logText()));
    await waitFor(() => /"kind":"suite-finished"[^\n]*"outcome":"rebase-failure"/.test(f.logText()));
    await sleep(500);
    assert.equal(f.targetHead(), f.targetBefore);
    assert.equal(f.suites.length, 0);
    assert.equal(f.card().gateResolutions, undefined);
    assert.equal((f.card().merges ?? []).length, 0);
    assert.equal(git('-C', f.wt, 'rev-parse', 'HEAD'), f.original);
    assert.equal(cardBranchIntegrated(f.card(), { repos: { Camp: f.repo } }), false);
    const mailText = () => f.hive.inbox('w1').map((m) => m.subject + '\n' + m.body).join('\n') + JSON.stringify(f.card().notes ?? '') + f.logText();
    // The send-back is routed after the suite-finished log line, so a loaded suite run can read the mail before it lands.
    await waitFor(() => /Could not rebase w1\/feature onto lime\/local/.test(mailText()) && /drops the target line/.test(mailText()));
    const mail = mailText();
    assert.match(mail, /Could not rebase w1\/feature onto lime\/local/);
    assert.match(mail, /drops the target line/);
  });
}
