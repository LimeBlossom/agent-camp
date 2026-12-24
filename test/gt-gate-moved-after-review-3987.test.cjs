'use strict';

// Card 3987, review send-back 1 item 2: when the target moves while the merge review runs, the WWR gate is run again
// inside the suite queue's hold. A gate that never ends there is abandoned at its bound and the merge is declined,
// so the queue is not held for ever.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');

const TARGET = 'master';
const BRANCH = 'w1/feature';
const GATE_BOUND_MS = 200;
const WAIT_CEILING_MS = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

test('a WWR gate that never ends after the target moved past the first gate declines the merge instead of hanging', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gt-moved-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'wwr');
  const remote = path.join(tmp, 'remote.git');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'wwr-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  git('init', '-q', '--bare', remote);
  git('-C', repo, 'remote', 'add', 'origin', remote);
  git('-C', repo, 'push', '-q', '-u', 'origin', TARGET);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'feature.txt', 'feature work\n');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gt-moved-floor-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: path.join(home, 'no-camp'), GT: repo, HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });

  const gates = [];
  hive.gtSuiteJobBoundMs = GATE_BOUND_MS;
  hive.gtSuiteRunner = (plan, options) => {
    gates.push({ plan, signal: options?.signal });
    return gates.length === 1 ? Promise.resolve({ ok: true, line: 'wwr gate green' }) : new Promise(() => {});
  };
  let stored = {};
  const reviewer = new MergeReviewer({
    repos: () => [repo],
    enabled: () => true,
    now: () => Date.parse('2026-12-11T10:00:00Z'),
    git: (cwd, args) => git('-C', cwd, ...args),
    runReview: async () => {
      return { ok: true, stdout: 'REVIEW_BEGIN\nNo defects found.\n```json\n{"findings":[]}\n```\nREVIEW_END\nCREDITS_USAGE {"route":"agent-sdk-review","cost_usd":0.01,"num_turns":1}\n' };
    },
    notifyBoss: () => {},
    postResult: () => {},
    verdicts: () => ({}),
    publishFindings: () => {},
    log: () => {},
    loadState: () => stored,
    saveState: (s) => { stored = JSON.parse(JSON.stringify(s)); }
  });
  hive.setMergeReviewer(reviewer);
  // The target moves after the first gate's green, before the merge reads it.
  const ffMerge = hive.ffMergeOffMain.bind(hive);
  let moved = false;
  hive.ffMergeOffMain = (...args) => {
    if (gates.length === 1 && args[5] === true && !moved) { moved = true; commit(repo, 'other.txt', 'someone else landed\n'); }
    return ffMerge(...args);
  };

  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'WWR', branch: BRANCH, steps: [{ title: 'work', kind: 'code' }], tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [],
    createdAt: '2026-12-11T09:00:00Z', brief: 'feature on w1/feature', notes: '', result: ''
  }]);
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', 'done-1.json'),
    JSON.stringify({ to: 'boss', act: 'done', subject: 'c done', body: `Branch: ${BRANCH}\nTokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.` }));
  hive.routeOnce();

  const mail = () => [...hive.inbox('god-1'), ...filedDigest(hive, 'god-1'), ...hive.inbox('w1')].map((m) => `${m.subject}\n${m.body}`).join('\n');
  const end = Date.now() + WAIT_CEILING_MS;
  while (Date.now() < end && !/WWR gate timed out/.test(mail())) await sleep(50);
  assert.match(mail(), /WWR gate timed out/, 'the abandoned gate is named in the decline');
  assert.ok(gates.length >= 2, 'the gate ran again on the moved target');
  assert.equal(gates[1].signal?.aborted, true, 'the abandoned run is told to stop');
  assert.equal(fs.existsSync(path.join(repo, 'feature.txt')), false, 'nothing merged');
  assert.doesNotMatch(git('-C', repo, 'log', '--format=%s', TARGET), /feature/);
});
