'use strict';

// Card 5370, what an infra merge failure does to Lime's approval (causes, head changes, other readers).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  git, commit, makeRepos, floor, fakeReviewer, MIN, HOUR, mih, hold, failRows, workerMail, tipOf, breakTarget, seedHold, scan
} = require('../test-support/merge-infra-hold-fixture.cjs');

// ── A killed typecheck ──

test('NEW in test/merge-infra-hold.test.cjs: a stub that signal-kills its own process; red on 6f605158c (there it is status fail, not infra)', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'package.json', JSON.stringify({ name: 'x', scripts: { typecheck: 'node -e "process.kill(process.pid,\'SIGKILL\')"' } }));
  const f = await floor(t, repos);
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before, 'nothing landed');
  assert.equal(hold(f)?.cause, 'host-limit');
  assert.equal(workerMail(f).length, 0, 'the worker is not told to fix types');
  assert.equal(f.bossMail().length, 0);
});

// ── Causes ──────────────────────────────────────────────────────────────────

test("infra failure keeps the approval: fails if approveAction undefined, review set, worker or Boss mailed", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  breakTarget(repos);
  f.answer('good');
  await f.idle();
  const a = f.get().approveAction;
  assert.ok(a, 'approveAction kept');
  assert.equal(a.infraHold?.cause, 'target-repo');
  assert.equal(a.infraHold.attempts, 1);
  assert.equal(f.get().review, undefined, 'no review set');
  assert.equal(f.bossMail().length, 0, 'the Boss is not mailed');
  assert.equal(workerMail(f).length, 0, 'the worker is not mailed');
  assert.equal(failRows(f).length, 1);
  assert.equal(failRows(f)[0].cause, 'target-repo');
});

test("non-infra exceptions carry no cause: fails if any cause set or approveAction kept", async (t) => {
  const repos = makeRepos(t);
  // Head moved since the ask: the pinned head is the base, not the branch tip.
  const f = await floor(t, repos, { action: { head: repos.base } });
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before);
  assert.equal(f.get().approveAction?.infraHold, undefined, 'no infraHold');
  assert.equal(failRows(f).length, 0, 'no typed cause row');
  assert.equal(f.get().approveAction, undefined, "today's exception path clears approveAction");
  const { classifyInfra, INFRA_CAUSES } = mih();
  assert.deepEqual([...INFRA_CAUSES].sort(), ['fetch', 'git-race', 'host-limit', 'review-service', 'target-repo', 'test-run', 'worktree']);
  assert.equal(classifyInfra(undefined, 'head moved since the ask'), undefined, 'no source tag, no cause');
});

test("no-credit review lands the merge unreviewed: fails if tip !== head or infraHold set", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = tipOf(repos);
  f.hive.setMergeReviewer(fakeReviewer({ [tip]: { state: 'unavailable' } }));
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), tip);
  assert.equal(failRows(f).length, 0);
  mih();
});

test("failed review holds, approval kept: fails if approveAction undefined or Boss mailed", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = tipOf(repos);
  f.hive.setMergeReviewer(fakeReviewer({ [tip]: { state: 'failed' } }));
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before);
  assert.ok(f.get().approveAction, 'approveAction kept');
  assert.equal(hold(f)?.cause, 'review-service');
  assert.equal(f.bossMail().length, 0, 'no Boss exception mail');
});

// ── Head changes and superseded approvals (retryGate) ───────────────────────

test("covered head change retries and lands: fails if tip not merged", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos);
  spawnSync('git', ['-C', repos.wt, 'commit', '-q', '--amend', '--no-edit'], { env: { ...process.env, GIT_COMMITTER_DATE: new Date(Date.now() + HOUR).toISOString() } });
  const moved = tipOf(repos);
  await scan(f);
  assert.equal(f.head(), moved, 'the re-pinned head landed');
});

test("superseded approval drops the hold, then answering the newer ask merges: fails if target moved before the answer, no card note, or tip !== head after Lime answers good", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos);
  const Q2 = '**Merge the feature (re-asked)?**';
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
    ...x, approveAction: { ...x.approveAction, q: Q2 }, humanQA: [...x.humanQA, { q: Q2, askedAt: new Date(Date.now() - 5 * MIN).toISOString() }]
  }));
  const before = f.head();
  await scan(f);
  assert.equal(f.head(), before, 'nothing merges before the answer');
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.match(String(f.get().notes), /supersed|newer ask/i);
  f.answer('good', Q2);
  await f.idle();
  assert.equal(f.head(), tipOf(repos));
});

test("done on a held card retries on the next scan, not inline: fails if merge runs inside routing or not on next scan", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { nextAt: new Date(Date.now() + 30 * MIN).toISOString() });
  const before = f.head();
  await f.workerDone('fixed the target');
  await f.idle();
  assert.equal(f.head(), before, 'no merge inside routing');
  assert.ok(Date.parse(hold(f).nextAt) <= Date.now(), 'nextAt pulled to now');
  await scan(f);
  assert.equal(f.head(), tipOf(repos));
});

// ── Other approveAction readers and clears ──────────────────────────────────

test("escalate and reassign keep the hold and retry: fails if infraHold dropped or no retry", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, {}, { assignee: 'w2', escalations: [{ at: new Date().toISOString(), reason: 'fixture' }] });
  assert.ok(hold(f));
  await scan(f);
  assert.equal(f.head(), tipOf(repos));
});

test("every approveAction clear drops infraHold: fails if a spread keeps infraHold", () => {
  const dir = path.join(__dirname, '..', 'src', 'main');
  const bad = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    fs.readFileSync(path.join(dir, name), 'utf8').split('\n').forEach((line, i) => {
      if (/approveAction:\s*\{\s*\.\.\./.test(line) && !/infraHold/.test(line)) bad.push(name + ':' + (i + 1));
    });
  }
  assert.deepEqual(bad, [], 'a spread of approveAction must say what happens to infraHold');
  mih();
});

// ── File size ───────────────────────────────────────────────────────────────

test('each merge-infra-hold test file holds at most 16 tests', () => {
  const files = fs.readdirSync(__dirname).filter((f) => /^merge-infra-hold.*\.test\.cjs$/.test(f));
  assert.ok(files.length > 1, 'the files were found');
  for (const f of files) {
    const count = fs.readFileSync(path.join(__dirname, f), 'utf8').match(/^test\(/gm)?.length ?? 0;
    assert.ok(count <= 16, `${f} holds ${count} tests: node's --test-timeout bounds a whole file, so split it`);
  }
});
