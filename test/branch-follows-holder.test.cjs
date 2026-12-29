'use strict';

// Whoever holds a card can finish it from their own branch, however the card reached them: a pool claim after a re-queue,
// or a direct assign with no assignee before it. The former worker's branch stays named on the card until its commits
// are on the new holder's branch or the base.
require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-branch-holder-scratch-'));
process.env.MD_HIVE_SCRATCH_ROOT = scratchRoot;
test.after(() => rmTree(scratchRoot));

const { HiveManager } = loadTs('src/main/hive.ts');
const { finishCard } = loadTs('src/main/workerTools.ts');
const { hasWorkInFlight } = loadTs('src/shared/mergeOnly.ts');

const ID = 'task-20261221152233-643';
const T0 = '2026-12-21T10:00:00.000Z';
const PROJECT = 'TestProj';
// The former worker has left the registry, so only the card says its prefix is a worker's.
const RETIRED = 'bulbasaur-mv1d931e';
const FORMER = `bulbasaur/${ID}`;
const OWN = `ada/${ID}`;
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function commitFile(repo, name) {
  fs.writeFileSync(path.join(repo, `${name.replace(/\//g, '-')}.txt`), `${name}\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', name);
}

/** A hive with Ada in it, a repo with one commit on main and on each named branch, and one card. */
async function floor(t, card, branches = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-branch-holder-'));
  t.after(() => rmTree(home));
  const root = path.join(home, 'hive');
  const repo = path.join(home, 'repo');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  commitFile(repo, 'base');
  for (const branch of branches) {
    git(repo, 'checkout', '-q', '-b', branch, 'main');
    commitFile(repo, branch);
  }
  git(repo, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: PROJECT, repo, base: 'main' }]));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'ada', name: 'Ada', provider: 'claude', cwd: path.join(home, 'ada') });
  assert.equal(hive.writeTasks([{
    id: ID, title: 'Card', status: 'todo', dependsOn: [], priority: 'medium', createdAt: T0, project: PROJECT, kind: 'code', brief: 'b', ...card
  }]), true);
  return { hive, root, repo, get: () => hive.tasks().tasks.find((c) => c.id === ID) };
}

const claimByAda = (f) => f.hive.claimPoolTask(JSON.parse(fs.readFileSync(path.join(f.root, 'tasks.json'), 'utf8')).tasks[0], 'ada', {
  workers: [{ id: 'ada', dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: [PROJECT] }]
});

/** finish_card run by Ada from the repo checked out on `branch`, with the harness's patch receipt answered. */
async function finishFrom(t, f, branch, cwd = f.repo) {
  git(f.repo, 'checkout', '-q', branch);
  const outbox = path.join(f.root, 'agents', 'ada', 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  const seen = [];
  const timer = setInterval(() => {
    for (const name of fs.readdirSync(outbox).filter((n) => n.includes('patch-') && n.endsWith('.json'))) {
      const file = path.join(outbox, name);
      const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.unlinkSync(file);
      seen.push(payload);
      fs.writeFileSync(path.join(outbox, '.receipts', `${payload.receiptId}.json`), JSON.stringify({ outcome: 'applied', id: payload.body.id, card: payload.body }));
    }
  }, fast.pollMs);
  t.after(() => clearInterval(timer));
  const res = await finishCard({ cardId: ID, brief: 'b', summary: 's', uncovered: [] }, { hiveRoot: f.root, agentId: 'ada', cwd }, fast);
  return { res, seen };
}

test('a pool re-queue then a claim by another worker: finish_card works from the new worker\'s branch', async (t) => {
  const f = await floor(t, {
    assignment: 'pool', status: 'doing', assignee: RETIRED, claimId: 'c1', claimedAt: T0, claimStartedAt: T0, branch: FORMER, resolvedBranch: FORMER
  }, [FORMER, OWN]);
  assert.equal(f.hive.requeuePoolCard(ID, `re-queued to pool: ${RETIRED} unavailable while doing`, { requeuedFrom: RETIRED }), true);
  assert.equal(f.get().assignee, '');
  assert.equal(f.get().branch, FORMER, 'a card nobody holds keeps its branch');

  assert.equal(claimByAda(f), true);
  assert.equal(f.get().assignee, 'ada');
  assert.equal(f.get().branch, undefined);
  assert.equal(f.get().resolvedBranch, undefined);
  assert.deepEqual(f.get().priorBranches, [FORMER]);

  const { res, seen } = await finishFrom(t, f, OWN);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(seen[0].body.testsReady.branch, OWN);
});

test('a direct assign of a card with an empty assignee: finish_card works from the new worker\'s branch', async (t) => {
  const f = await floor(t, { assignee: '', requeuedFrom: RETIRED, branch: FORMER }, [FORMER, OWN]);
  assert.equal(f.hive.patchTask(ID, { assignee: 'ada' }), true);
  assert.equal(f.get().branch, undefined);
  assert.deepEqual(f.get().priorBranches, [FORMER]);

  const { res, seen } = await finishFrom(t, f, OWN);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(seen[0].body.testsReady.branch, OWN);
});

test('card 643: the worker is read from the branch prefix when the card names no earlier worker', async (t) => {
  const f = await floor(t, {
    assignee: '', branch: 'squirtle/x',
    testsReady: { branch: 'squirtle/x', worktree: '/old/wt', head: 'abc', then: 'implement', declaredAt: T0 }
  });
  await f.hive.ensureAgent({ id: 'squirtle-abc123', name: 'Squirtle', provider: 'claude', cwd: path.dirname(f.root) });
  assert.equal(f.hive.patchTask(ID, { assignee: 'ada' }), true);
  const card = f.get();
  assert.equal(card.branch, undefined);
  assert.equal(card.testsReady.branch, undefined);
  assert.equal(card.testsReady.head, 'abc', 'the tests head still says where the tests are');
  assert.equal(card.testsReady.formerBranch, 'squirtle/x', 'the tests step judge reads the dropped name');
  assert.equal(card.testsReady.worktree, '/old/wt');
  assert.deepEqual(card.priorBranches, ['squirtle/x']);
});

test('a claim keeps a shared branch and the holder\'s own', async (t) => {
  for (const extra of [
    { branch: 'lime/shared' },
    { branch: OWN }  ]) {
    const f = await floor(t, { assignment: 'pool', requeuedFrom: RETIRED, ...extra });
    assert.equal(claimByAda(f), true);
    assert.equal(f.get().branch, extra.branch);
    assert.equal(f.get().priorBranches, undefined);
  }
});

test('a held approval moved to a free worker for its rebase keeps the branch it lands', async (t) => {
  const action = { branch: FORMER, head: 'abc', target: 'main', q: 'Merge?' };
  const f = await floor(t, { assignee: '', requeuedFrom: RETIRED, approveAction: action });
  assert.equal(f.hive.patchTask(ID, { assignee: 'ada', approveAction: { ...action, pendingRebase: { attempts: 1, requestedAt: T0 } } }), true);
  assert.equal(f.get().approveAction.branch, FORMER);
});

test('a write that closes the card keeps its branch as the record of what landed', async (t) => {
  const f = await floor(t, { assignee: '', requeuedFrom: RETIRED, branch: FORMER });
  assert.equal(f.hive.writeTasks([{ ...f.get(), assignee: 'ada', status: 'done' }]), true);
  assert.equal(f.get().branch, FORMER);
});

test('unmerged commits on the old branch stay named on the card until the new worker has them', async (t) => {
  // Neither name carries the card id, so a start does not find them by itself.
  const wanted = 'bulbasaur/odd-name';
  const landed = 'bulbasaur/landed';
  const f = await floor(t, { assignee: '', requeuedFrom: RETIRED, branch: wanted, resolvedBranch: landed }, [wanted, landed]);
  // main moves first, so the landed commit gets a new hash and only its patch id matches.
  commitFile(f.repo, 'main-moved');
  git(f.repo, 'cherry-pick', landed);
  assert.equal(f.hive.patchTask(ID, { assignee: 'ada', status: 'doing' }), true);
  assert.deepEqual(f.get().priorBranches, [wanted, landed]);

  const start = () => f.hive.workerContext(f.hive.registry().agents.ada, f.root, false);
  const ctx = await start();
  assert.equal(git(ctx.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), OWN);
  assert.deepEqual(ctx.otherBranches, [wanted], 'the start line names it');
  assert.deepEqual(f.get().priorBranches, [wanted]);

  const tip = git(f.repo, 'rev-parse', wanted);
  git(ctx.cwd, 'cherry-pick', wanted);
  const again = await start();
  assert.equal(again.otherBranches, undefined);
  assert.equal(f.get().priorBranches, undefined);
  assert.equal(git(f.repo, 'rev-parse', wanted), tip, 'the former worker\'s branch is never moved');
});

test('a merge commit on the old branch keeps it named, and a branch that is gone is not', async (t) => {
  const { unmergedBranches } = loadTs('src/main/branchTakeover.ts');
  const f = await floor(t, {}, ['bulbasaur/side', 'bulbasaur/merged']);
  git(f.repo, 'checkout', '-q', 'bulbasaur/merged');
  git(f.repo, 'merge', '-q', '--no-edit', 'bulbasaur/side');
  git(f.repo, 'checkout', '-q', 'main');
  git(f.repo, 'cherry-pick', 'bulbasaur/side');
  git(f.repo, 'cherry-pick', 'bulbasaur/merged^1');
  assert.deepEqual(await unmergedBranches(f.repo, ['bulbasaur/side', 'bulbasaur/merged', 'bulbasaur/gone'], ['main']), ['bulbasaur/merged']);
});

test('merge-only still counts a card whose former branch was dropped as work in flight', () => {
  assert.equal(hasWorkInFlight({ status: 'todo' }), false);
  assert.equal(hasWorkInFlight({ status: 'todo', priorBranches: [FORMER] }), true);
});

test('merged once, sent back, claimed by another worker: finish_card sends the new worker\'s head', async (t) => {
  const f = await floor(t, { assignment: 'pool', requeuedFrom: RETIRED, branch: FORMER, resolvedBranch: FORMER }, [FORMER, OWN]);
  git(f.repo, 'merge', '-q', '--no-ff', '-m', 'land', FORMER);
  const landed = git(f.repo, 'rev-parse', FORMER);
  assert.equal(f.hive.patchTask(ID, { sentBackHead: { head: landed, at: T0 } }), true);
  assert.equal(claimByAda(f), true);
  const { res, seen } = await finishFrom(t, f, OWN);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(seen[0].body.testsReady.branch, OWN);
});

test('a card still on a former worker\'s branch: finish_card takes the caller\'s own branch of the card', async (t) => {
  const f = await floor(t, { assignee: 'ada', branch: FORMER }, [FORMER]);
  await f.hive.ensureAgent({ id: RETIRED, name: 'Bulbasaur', provider: 'claude', cwd: path.dirname(f.root) });
  git(f.repo, 'merge', '-q', '--no-ff', '-m', 'land', FORMER);
  const theirs = fs.mkdtempSync(path.join(scratchRoot, 'bulbasaur-'));
  git(f.repo, 'worktree', 'add', '-q', path.join(theirs, 'wt'), FORMER);
  fs.mkdirSync(path.join(scratchRoot, 'ada'), { recursive: true });
  const mine = path.join(fs.mkdtempSync(path.join(scratchRoot, 'ada', 'case-')), 'wt');
  const rescue = `rescue/${ID}/ada`;
  git(f.repo, 'worktree', 'add', '-q', '-b', rescue, mine, 'main');
  commitFile(mine, 'mine');
  const { res, seen } = await finishFrom(t, f, 'main', mine);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(seen[0].body.testsReady.branch, rescue);
});

test('a card on a former worker\'s branch with no branch of the caller\'s: finish_card says whose it is', async (t) => {
  // The card's field names a branch that is gone, so nothing picks between the two that exist.
  const f = await floor(t, { assignee: 'ada', branch: FORMER }, [`charmander/${ID}`, `squirtle/${ID}`]);
  for (const [id, name] of [[RETIRED, 'Bulbasaur'], ['charmander-abc123', 'Charmander'], ['squirtle-abc123', 'Squirtle']]) {
    await f.hive.ensureAgent({ id, name, provider: 'claude', cwd: path.dirname(f.root) });
  }
  const { res } = await finishFrom(t, f, 'main');
  assert.ok(res.isError);
  assert.match(res.content[0].text, new RegExp(`records branch ${FORMER}, another worker's`));
});
