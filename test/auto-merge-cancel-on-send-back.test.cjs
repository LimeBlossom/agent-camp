'use strict';

// Card lo9a1s: a send-back that lands while the merge review runs cancels the pending auto-merge.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const TARGET = 'master';
const BRANCH = 'w1/feature';
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no extra turns' };

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};

async function floor(t, sendBackDuringReview, closing, sendBackAfterCheck, sentHeadOf) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-cancel-sendback-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git('-C', repo, 'add', 'base.txt');
  git('-C', repo, 'commit', '-qm', 'base');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature\n');
  git('-C', wt, 'add', 'feature.txt');
  git('-C', wt, 'commit', '-qm', 'feature');
  const head = git('-C', wt, 'rev-parse', 'HEAD');
  const sentHead = sentHeadOf ? sentHeadOf({ repo, wt, head }) : head;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-cancel-sendback-floor-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { GT: repo, HoHo: path.join(home, 'no-hoho'), Camp: path.join(home, 'no-camp') } });
  hive.setApprovedMergeDeps({ scratchRoot: scratch, cleanup: () => false });
  hive.writtenAtOf = () => Date.now();
  hive.setMergeReviewer({
    reviewBranch: async () => {
      if (sendBackDuringReview) hive.patchTask('c', { status: 'todo', sentBackHead: { head: sentHead, at: new Date().toISOString(), by: 'god-1' } });
      return { ok: true, skipped: false, blocking: [], nonBlocking: [] };
    }
  });
  // recordOwedFindings runs after the first send-back check and before the final merge call.
  if (sendBackAfterCheck) hive.recordOwedFindings = () => hive.patchTask('c', { status: 'todo', sentBackHead: { head: sentHead, at: new Date().toISOString(), by: 'god-1' } });
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'WWR', steps: [{ title: 'work', kind: 'code' }], dependsOn: [], tokens: TOKENS, branch: BRANCH }]);
  await hive.runPreMergeReviewAndFinish(
    'w1', 'god-1',
    { id: 'm1', from: 'w1', to: 'god-1', act: 'done', subject: 'Done c', body: 'Implemented on ' + BRANCH + ' @ ' + head.slice(0, 8) + ' in ' + wt + '.\n\n# tests 12\n# pass 12\n# fail 0', timestamp: new Date().toISOString(), writtenAt: Date.now() },
    { repo, branch: BRANCH, head, target: TARGET, testLine: '# tests 12\n# pass 12\n# fail 0', cardId: 'c', worktree: wt },
    hive.readLedger(),
    [{ id: 'god-1', name: 'Boss' }, { id: 'w1', name: 'Worker' }],
    closing,
    // Card 3987: a WWR merge lands only on Camp's own suite evidence for this exact pair.
    { repo, base: git('-C', repo, 'rev-parse', TARGET), candidate: head, result: { ok: true, line: 'wwr gate green' } }
  );
  await hive.flushWrites();
  return { hive, repo, head, targetTip: git('-C', repo, 'rev-parse', TARGET), base: git('-C', repo, 'rev-parse', TARGET + '~0') };
}

test('a send-back landing during the merge review cancels the merge', async (t) => {
  const { hive, head, targetTip } = await floor(t, true, false);
  assert.notEqual(targetTip, head, 'the sent-back head must not land on the target');
  assert.ok(hive.logTail(500).some((r) => r.kind === 'auto-merge-cancelled-sent-back' && r.id === 'c'), 'the cancel is logged');
  assert.equal(hive.readLedger().find((c) => c.id === 'c').status, 'todo', 'the send-back keeps the card with the worker');
});

test('with no send-back the same review still merges', async (t) => {
  const { hive, head, targetTip } = await floor(t, false, false);
  assert.ok(!hive.logTail(500).some((r) => r.kind === 'auto-merge-cancelled-sent-back'));
  assert.equal(targetTip, head, 'control: the merge lands');
});

test('a send-back landing after the first check, just before the final merge, still cancels it', async (t) => {
  const { hive, head, targetTip } = await floor(t, false, false, true);
  assert.notEqual(targetTip, head, 'the sent-back head must not land on the target');
  assert.ok(hive.logTail(500).some((r) => r.kind === 'auto-merge-cancelled-sent-back' && r.id === 'c'));
});

// A commit one past the merge head that the branch never points at, so the branch tip (and the merge head) stay put.
const childCommit = ({ wt, head }) => git('-C', wt, 'commit-tree', head + '^{tree}', '-p', head, '-m', 'sent-back descendant');

test('an explicit Boss close still merges despite a send-back at the head', async (t) => {
  const { hive, head, targetTip } = await floor(t, true, true);
  assert.equal(targetTip, head, 'closing overrides the send-back');
  assert.ok(!hive.logTail(500).some((r) => r.kind === 'auto-merge-cancelled-sent-back'));
});

test('a send-back at a descendant of the merge head cancels the merge', async (t) => {
  const { hive, head, targetTip } = await floor(t, true, false, false, childCommit);
  assert.notEqual(targetTip, head, 'the merge head is covered by the later send-back');
  assert.ok(hive.logTail(500).some((r) => r.kind === 'auto-merge-cancelled-sent-back' && r.id === 'c'));
});

test('a stale send-back at an older ancestor of the merge head does not cancel it', async (t) => {
  const { hive, head, targetTip } = await floor(t, true, false, false, ({ repo }) => git('-C', repo, 'rev-parse', TARGET));
  assert.equal(targetTip, head, 'the head is newer than the sent-back one, so it merges');
  assert.ok(!hive.logTail(500).some((r) => r.kind === 'auto-merge-cancelled-sent-back'));
});
