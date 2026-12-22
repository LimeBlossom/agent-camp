'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { ownerWatchSource } = require('../test-support/owner-watch.cjs');
const {
  rejectPush,
  stageCampSuite,
  classifyApproveAnswer,
  APPROVE_ALLOWLIST,
  approvedTestFiles,
  limeApprovalFor,
  limeApprovalCovers,
  approvalNewCommitsNote,
  runApprovedTests,
  pruneApprovedScratch,
  killTestRun,
  isCardBlocked,
  askLime,
  planTaskMessage,
  HiveManager,
  TARGET,
  BRANCH,
  Q,
  TOKENS_FIELD,
  TOKEN_REVIEW,
  PASS_TEST_FILE,
  RED_TEST,
  TIP,
  sleep,
  until,
  TIMER_NEVER_FIRES_MS,
  expireHeldRebase,
  git,
  cherryPickLater,
  put,
  commit,
  makeRepos,
  floor
} = require('../test-support/approved-merge-fixture.cjs');

test('approvalNewCommitsNote names only the commits past what Lime approved, and is empty when nothing is new', (t) => {
  const repos = makeRepos(t);
  const rev = `refs/heads/${BRANCH}`;
  const approved = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const card = { limeApproval: limeApprovalFor({ repo: repos.repo, target: TARGET, head: approved }, '2026-12-07T00:24:08Z') };
  assert.equal(approvalNewCommitsNote(card, repos.repo, TARGET, rev), '', 'nothing new past the approved head');
  commit(repos.wt, 'later.txt', 'a later fix\n');
  const note = approvalNewCommitsNote(card, repos.repo, TARGET, rev);
  assert.match(note, /Lime already approved the rest of this branch; ask her only about the new commit: /);
  assert.equal(note.includes(approved.slice(0, 7)), false, 'the approved commit is not listed');
  const later = git('-C', repos.wt, 'rev-parse', 'HEAD');
  assert.ok(note.includes(later.slice(0, 7)), 'the new commit is listed');
  assert.equal(note.includes(repos.base.slice(0, 7)), false, 'the base commit is not listed');
  assert.equal(approvalNewCommitsNote({}, repos.repo, TARGET, rev), '', 'no approval, no note');
});


// ── Card 3961: the carried approval is recorded when a later head lands ──────

const carriedRows = async (f) => {
  await f.hive.flushWrites();
  return fs.readFileSync(path.join(f.hive.root(), 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'lime-approval-carried');
};

test('an auto-merge that lands a head past the one Lime approved logs lime-approval-carried and notes the card', async (t) => {
  const repos = makeRepos(t);
  const approved = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await floor(t, repos, { action: null, card: { limeApproval: limeApprovalFor({ repo: repos.repo, target: TARGET, head: approved, branch: BRANCH }, '2026-12-07T00:24:08Z') } });
  commit(repos.wt, 'later.txt', 'a later fix\n');
  const later = git('-C', repos.wt, 'rev-parse', 'HEAD');
  f.hive.recordAutoMergeSuccess('w1', 'god-1', { repo: repos.repo, branch: BRANCH, head: later, target: TARGET, testLine: 'ok', cardId: 'c' });
  const rows = await carriedRows(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'c');
  assert.equal(rows[0].approvedHead, approved);
  assert.equal(rows[0].head, later);
  assert.equal(rows[0].branch, BRANCH);
  assert.equal(rows[0].target, TARGET);
  const notes = String(f.get().notes);
  assert.ok(notes.includes(`merged ${later.slice(0, 8)} on Lime's approval of ${approved.slice(0, 8)}, carried to the later head`), notes);
});

test('an auto-merge of exactly the approved head writes no carried-approval row or note', async (t) => {
  const repos = makeRepos(t);
  const approved = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await floor(t, repos, { action: null, card: { limeApproval: limeApprovalFor({ repo: repos.repo, target: TARGET, head: approved, branch: BRANCH }, '2026-12-07T00:24:08Z') } });
  f.hive.recordAutoMergeSuccess('w1', 'god-1', { repo: repos.repo, branch: BRANCH, head: approved, target: TARGET, testLine: 'ok', cardId: 'c' });
  assert.equal((await carriedRows(f)).length, 0);
  assert.equal(String(f.get().notes).includes('carried to the later head'), false);
});

test('an auto-merge on a card Lime never approved writes no carried-approval row', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null });
  f.hive.recordAutoMergeSuccess('w1', 'god-1', { repo: repos.repo, branch: BRANCH, head: git('-C', repos.wt, 'rev-parse', 'HEAD'), target: TARGET, testLine: 'ok', cardId: 'c' });
  assert.equal((await carriedRows(f)).length, 0);
});

// ── Review fixes (card 2170): empty picks, mid-run conflicts, busy bounces, scratch leaks, the test-run process group ──

const SLOW_TEST = "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst fs = require('node:fs');\ntest('slow feature file', async () => {\n  await new Promise((r) => setTimeout(r, 1500));\n  assert.equal(fs.existsSync('src/feature.txt'), true);\n});\n";
/** Scratch worktrees an approved cherry-pick opened that git still lists on `repo`. */
const scratchTrees = (repo) => git('-C', repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ') && /camp-(tmp-)?approved-/.test(l));
const rebaseRequests = (f) => f.hive.inbox('w1').filter((m) => m.act === 'request' && /rebase/i.test(m.subject + ' ' + m.body));

test('target moved and already holds one of the approved commits: that empty pick is skipped, the rest lands, no rebase request', async (t) => {
  const repos = makeRepos(t);
  const first = git('-C', repos.wt, 'rev-parse', 'HEAD');
  commit(repos.wt, 'src/second.txt', 'second\n');
  const f = await floor(t, repos);
  cherryPickLater(repos.repo, first);
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  const moved = f.head();

  f.answer('good');
  await f.idle();
  assert.equal(f.get().status, 'done', 'the card closes: the already-landed commit is not a conflict');
  assert.equal(git('-C', repos.repo, 'rev-list', '--count', `${moved}..HEAD`), '1', 'only the commit the target lacked lands');
  assert.equal(git('-C', repos.repo, 'show', 'HEAD:src/second.txt'), 'second');
  assert.equal(f.get().approveAction, undefined);
  assert.equal(rebaseRequests(f).length, 0, 'no rebase request');
  assert.deepEqual(scratchTrees(repos.repo), []);
});

test('target moved, the second of three picked commits conflicts: the target is untouched, the scratch is gone, the rebase names that commit', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'src/clash.txt', 'branch side\n');
  const clash = git('-C', repos.wt, 'rev-parse', 'HEAD');
  commit(repos.wt, 'src/third.txt', 'third\n');
  const f = await floor(t, repos, { live: ['w1'] });
  commit(repos.repo, 'src/clash.txt', 'target side\n');
  const moved = f.head();

  f.answer('good');
  await f.idle();
  assert.equal(f.head(), moved, 'nothing landed on the target');
  assert.equal(git('-C', repos.repo, 'status', '--porcelain'), '', 'no conflict left in the target tree');
  assert.ok(f.get().approveAction.pendingRebase, 'the approval is held for the retry');
  assert.match(f.bossMail().at(-1).body, new RegExp(clash.slice(0, 8)), 'the Boss hears which commit conflicts');
  assert.deepEqual(scratchTrees(repos.repo), [], 'the scratch worktree is removed');
});

test('an approve bounced off a busy repo records no Lime approval on a net-higher card', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', SLOW_TEST);
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  f.answer('good');
  assert.ok(f.hive.approvedRuns.size > 0, 'the first approve holds the repo');

  const q2 = '**Merge the other card?**';
  const c = f.get();
  const { limeApproval: _held, ...rest } = c;
  const higher = { ...TOKENS_FIELD, net: 'higher' };
  f.hive.writeTasks([c, { ...rest, id: 'd', tokens: higher, humanQA: [{ q: q2, askedAt: '2026-11-12T00:00:00Z', a: 'good', answeredAt: new Date().toISOString() }], approveAction: { ...c.approveAction, q: q2, tokensAtAsk: higher } }]);
  assert.deepEqual(f.hive.routeHumanAnswer('d', q2, 'good'), { assignee: null, boss: true });
  assert.match(f.bossMail().at(-1).body, /busy/i);
  const d = f.hive.tasks().tasks.find((x) => x.id === 'd');
  assert.equal(d.tokens.limeApproval, undefined, 'the bounced approve does not stand as Lime approving a net-higher cost');
  assert.equal(d.limeApproval, undefined, 'nor as an approval of the merge');
  await f.idle();
});

for (const { name, block } of [
  { name: 'the node_modules link cannot be made', block: (repo) => commit(repo, 'node_modules', 'a file where the link goes\n') },
  { name: 'the test file list cannot be read', block: (repo) => commit(repo, 'test', 'a file where the test folder goes\n') }
]) {
  test(`target moved and ${name}: the scratch worktree is removed and the Boss hears`, async (t) => {
    const repos = makeRepos(t);
    const f = await floor(t, repos);
    block(repos.repo);
    const moved = f.head();
    assert.doesNotThrow(() => f.answer('good'));
    await f.idle();
    assert.equal(f.head(), moved, 'nothing landed');
    assert.deepEqual(scratchTrees(repos.repo), [], 'no scratch worktree is left behind');
    assert.notEqual(f.get().status, 'done');
    assert.ok(f.bossMail().length >= 1, 'the Boss hears');
  });
}

test('the startup prune removes dead runs\' scratch worktrees, keeps the node_modules they linked, a live run\'s scratch and other folders', (t) => {
  const repos = makeRepos(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-approved-prune-'));
  t.after(() => rmTree(root));
  const modules = path.join(repos.repo, 'node_modules');
  fs.mkdirSync(modules);
  fs.writeFileSync(path.join(modules, 'keep.txt'), 'installed\n');
  // No OS hands out this pid (Linux caps pids at 2^22, macOS below 10^5, Windows pids are multiples of 4),
  // so it stays dead for the whole test, where a reaped child's pid could be reused.
  const deadPid = 2 ** 31 - 2;
  const legacy = path.join(root, 'camp-approved-a1B2c3');
  const dead = path.join(root, `camp-approved-${deadPid}-x1y2z3`);
  const live = path.join(root, `camp-approved-${process.ppid}-l1v2e3`);
  for (const dir of [legacy, dead, live]) {
    git('-C', repos.repo, 'worktree', 'add', '-q', '--detach', dir, TARGET);
    fs.symlinkSync(modules, path.join(dir, 'node_modules'), 'dir');
  }
  const { campTempPrefix } = loadTs('src/main/campTempDir.ts');
  const owned = (suffix, owner) => {
    const dir = path.join(root, campTempPrefix('approved', owner) + suffix);
    fs.mkdirSync(dir);
    git('-C', repos.repo, 'worktree', 'add', '-q', '--detach', path.join(dir, 'wt'), TARGET);
    fs.symlinkSync(modules, path.join(dir, 'wt', 'node_modules'), 'dir');
    return dir;
  };
  const markedDead = owned('dead11', { pid: deadPid, start: '1', pidns: null });
  const markedReused = owned('reus11', { pid: process.pid, start: '1', pidns: null });
  const markedLive = owned('live11', loadTs('src/main/campTempDir.ts').thisOwner());
  const other = path.join(root, 'something-else');
  fs.mkdirSync(other);

  pruneApprovedScratch(root);
  assert.equal(fs.existsSync(markedDead), false, 'a marked scratch whose owner is dead is removed');
  assert.equal(fs.existsSync(markedReused), false, 'a reused pid is not the owner');
  assert.equal(fs.existsSync(markedLive), true, 'a marked scratch of a live owner is kept');
  assert.equal(fs.existsSync(legacy), false, 'a scratch from before the pid was named is removed');
  assert.equal(fs.existsSync(dead), false, 'a scratch whose Camp is gone is removed');
  assert.equal(fs.existsSync(live), true, 'a scratch of a running Camp is kept');
  assert.equal(fs.existsSync(other), true);
  assert.equal(fs.readFileSync(path.join(modules, 'keep.txt'), 'utf8'), 'installed\n', 'the linked node_modules is untouched');
  assert.deepEqual(scratchTrees(repos.repo).map((l) => path.basename(l)), [path.basename(live), 'wt'].sort(), 'git no longer lists the removed ones');
});

test('a scoped run past its timeout is killed with every process it started', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-approved-timeout-'));
  t.after(() => rmTree(dir));
  const pidFile = path.join(dir, 'grandchild.pid');
  put(dir, 'test/hang.test.cjs', `const { spawn } = require('node:child_process');\nconst fs = require('node:fs');\nconst test = require('node:test');\ntest('hangs', async () => {\n  const c = spawn(process.execPath, ['-e', ${JSON.stringify(ownerWatchSource())}], { stdio: 'ignore' });\n  fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));\n  await new Promise(() => {});\n});\n${ownerWatchSource()}\n`);
  const started = Date.now();
  const r = await runApprovedTests(dir, ['test/hang.test.cjs'], { timeoutMs: 3000 });
  assert.equal(r.ok, false);
  assert.match(r.detail, /timed out/);
  assert.ok(Date.now() - started < 20000, 'it settles on the timeout, not when the grandchild ends');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await until(() => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } }, 'the grandchild is gone');
  assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the grandchild the test file started is dead');
});

test('on Windows, where a process group cannot be signalled, the timeout kill falls back to killing the run itself', async () => {
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exited = new Promise((r) => child.on('exit', (code, signal) => r(signal)));
  killTestRun(child, 'win32');
  const signal = await Promise.race([exited, sleep(5000).then(() => 'still running')]);
  if (signal === 'still running') child.kill('SIGKILL');
  assert.equal(signal, 'SIGKILL', 'the run is killed');
});

test('a scoped run whose node cannot start settles red with the spawn error', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-approved-spawn-'));
  t.after(() => rmTree(dir));
  put(dir, 'test/a.test.cjs', PASS_TEST_FILE);
  const r = await runApprovedTests(dir, ['test/a.test.cjs'], { node: path.join(dir, 'no-such-node') });
  assert.equal(r.ok, false);
  assert.match(r.detail, /ENOENT/);
});

test('a child-replayed push-failure ask keeps its scope, so a later push clears the Boss-mail dedupe', async (t) => {
  const repos = makeRepos(t);
  const hook = path.join(repos.remote, 'hooks', 'pre-receive');
  rejectPush(repos);
  const f = await floor(t, repos, { action: null, card: { humanQA: [] } });
  git('-C', repos.repo, 'merge', '--ff-only', BRANCH);
  const head = f.head();
  const pushMail = () => f.bossMail().filter((m) => m.subject === 'Push failed after a merge');
  const replay = () => {
    f.hive.replayLand([{ kind: 'ask', question: 'Push failed: rejected by test hook\nLeave local?', scope: { repo: repos.repo, target: TARGET } }]);
    f.hive.flushDeferredAsks();
  };
  replay();
  assert.equal(pushMail().length, 1);
  replay();
  assert.equal(pushMail().length, 1, 'the same failure is not mailed twice');
  fs.rmSync(hook);
  assert.equal(f.hive.landPush('merge-tool', repos.repo, TARGET, head).state, 'pushed');
  replay();
  assert.equal(pushMail().length, 2, 'the push cleared the dedupe, so a new failure is mailed');
});

