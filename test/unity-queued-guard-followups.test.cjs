'use strict';
// Stays real-disk and real-git: the worktree guard (cardClone.ts) is judged against real git repositories and real queue folders, not a broker seam.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

require('../test-support/fixture-identity.cjs');

/**
 * camp-unity-queued-guard-followups: the queued-Unity switch guard counts only the requests whose
 * project lies in the worktree being switched; finished or non-request files are not counted; the
 * hive.ts wiring passes the worktree; a claim a restart left in .running is failed with a clear
 * reason and mailed to its agent; a detached checkout is named as such in the refusal.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { unityQueuedRuns, ensureCardClone, queuedRunsFor } = loadTs('src/main/cardClone.ts');
const { UnityBroker } = loadTs('src/main/unityBroker.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const real = (p) => fs.realpathSync(p);
const mkTmp = (t, prefix) => { const d = real(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); t.after(() => rmTree(d)); return d; };

function queue(agentDir) {
  const q = path.join(agentDir, 'unity-requests');
  fs.mkdirSync(path.join(q, '.running'), { recursive: true });
  fs.mkdirSync(path.join(q, '.done'), { recursive: true });
  fs.mkdirSync(path.join(q, '.failed'), { recursive: true });
  return q;
}

test('a queued request counts for the worktree its project lies in, not for another repo', (t) => {
  const tmp = mkTmp(t, 'md-guard-count-');
  const wtA = path.join(tmp, 'RepoA-x'); const wtB = path.join(tmp, 'RepoB-x');
  fs.mkdirSync(path.join(wtA, 'Game'), { recursive: true }); fs.mkdirSync(path.join(wtB, 'Game'), { recursive: true });
  const agent = path.join(tmp, 'agents', 'w1');
  const q = queue(agent);
  fs.writeFileSync(path.join(q, 'a.json'), JSON.stringify({ project: path.join(wtA, 'Game') }));
  assert.equal(unityQueuedRuns(agent, wtA), 1, 'the run for repo A blocks A');
  assert.equal(unityQueuedRuns(agent, wtB), 0, 'the run for repo A does not block B');
});

test('a relative project resolves against the worktree being switched', (t) => {
  const tmp = mkTmp(t, 'md-guard-rel-');
  const wt = path.join(tmp, 'Repo-x');
  fs.mkdirSync(path.join(wt, 'Game'), { recursive: true });
  const agent = path.join(tmp, 'agents', 'w1');
  fs.writeFileSync(path.join(queue(agent), 'r.json'), JSON.stringify({ project: 'Game' }));
  assert.equal(unityQueuedRuns(agent, wt), 1);
});

test('finished, failed, claimed-by-other and non-request files are not counted', (t) => {
  const tmp = mkTmp(t, 'md-guard-skip-');
  const wt = path.join(tmp, 'Repo-x');
  fs.mkdirSync(wt, { recursive: true });
  const agent = path.join(tmp, 'agents', 'w1');
  const q = queue(agent);
  const req = JSON.stringify({ project: wt });
  fs.writeFileSync(path.join(q, '.done', 'old.json'), req);
  fs.writeFileSync(path.join(q, '.failed', 'bad.json'), req);
  fs.writeFileSync(path.join(q, 'notes.txt'), req);
  fs.writeFileSync(path.join(q, 'half.json.tmp'), req);
  assert.equal(unityQueuedRuns(agent, wt), 0);
  fs.writeFileSync(path.join(q, '.running', 'live.json'), req);
  assert.equal(unityQueuedRuns(agent, wt), 1, 'a live claim in .running is counted');
});

test('an unreadable request cannot be placed, so it counts for any worktree (conservative)', (t) => {
  const tmp = mkTmp(t, 'md-guard-bad-');
  const agent = path.join(tmp, 'agents', 'w1');
  fs.writeFileSync(path.join(queue(agent), 'broken.json'), '{ not json');
  assert.equal(unityQueuedRuns(agent, path.join(tmp, 'Repo-x')), 1);
});

test('the hive wiring passes the worktree and counts through the agent folder', async (t) => {
  const tmp = mkTmp(t, 'md-guard-wire-');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'Base');
  const scratch = path.join(tmp, 'scratch');
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own, { recursive: true });
  const dir = path.join(own, 'repo-Fx');
  const base = { repo, base: 'lime/local', own, scratchRoots: [scratch], dir, cardId: 'c' };
  const first = await ensureCardClone({ ...base, branch: 'fx/card-a' });
  assert.ok('cwd' in first, JSON.stringify(first));
  const hive = path.join(tmp, 'hive');
  const q = queue(path.join(hive, 'agents', 'fx-1'));
  fs.writeFileSync(path.join(q, 'r.json'), JSON.stringify({ project: dir }));
  const got = await ensureCardClone({ ...base, branch: 'fx/card-b', cardId: 'card-b', queuedUnityRuns: queuedRunsFor(hive) });
  assert.ok(!('cwd' in got), 'the queued run for this worktree defers the switch');
  assert.match(got.error, /1 Unity runs/);
});

test('a claim a restart left in .running is failed with the restart reason and mailed to its agent', async (t) => {
  const tmp = mkTmp(t, 'md-guard-stale-');
  const hive = path.join(tmp, 'hive');
  const wt = path.join(tmp, 'Repo-x');
  fs.mkdirSync(path.join(wt, 'Game'), { recursive: true });
  const agentDir = path.join(hive, 'agents', 'w1');
  const q = queue(agentDir);
  const claim = path.join(q, '.running', 'r9.json');
  fs.writeFileSync(claim, JSON.stringify({ project: path.join(wt, 'Game') }));
  const notes = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive, agent: () => ({ unity: true, cwd: wt, extraDirs: [] }),
    notify: (id, subject, body) => notes.push({ id, subject, body }), log: () => {},
    editorRoot: () => tmp, bwrapPath: '/nonexistent/bwrap', home: tmp,
    startDisplay: async () => ({ display: 1, socket: '/nonexistent', stop: async () => {} }),
    now: () => Date.now(), unityProcesses: () => []
  }));
  await broker.tick();
  assert.equal(fs.existsSync(claim), false, 'the claim left .running');
  const failed = path.join(q, '.failed', 'r9.json');
  assert.ok(fs.existsSync(failed), 'the request is kept under .failed, not lost');
  const mail = notes.find((n) => n.id === 'w1' && /r9 failed/.test(n.subject));
  assert.ok(mail, 'the agent is mailed');
  assert.match(mail.body, /Camp restarted while this run was in flight; resubmit/);
  const result = JSON.parse(fs.readFileSync(/Result: (.+)/.exec(mail.body)[1].trim(), 'utf8'));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'Camp restarted while this run was in flight; resubmit');
  assert.equal(unityQueuedRuns(agentDir, wt), 0, 'a stale claim no longer blocks the worktree');
});

test('a refusal on a detached checkout says so, not "branch HEAD"', async (t) => {
  const tmp = mkTmp(t, 'md-guard-detach-');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'Base');
  const scratch = path.join(tmp, 'scratch');
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own, { recursive: true });
  const dir = path.join(own, 'repo-Fx');
  const base = { repo, base: 'lime/local', own, scratchRoots: [scratch], dir, cardId: 'c' };
  assert.ok('cwd' in await ensureCardClone({ ...base, branch: 'fx/card-a' }));
  git(dir, 'switch', '--detach', '-q');
  const got = await ensureCardClone({ ...base, branch: 'fx/card-b', cardId: 'card-b', queuedUnityRuns: () => 2 });
  assert.ok(!('cwd' in got));
  assert.match(got.error, /a detached checkout/);
  assert.doesNotMatch(got.error, /branch HEAD/);
});
