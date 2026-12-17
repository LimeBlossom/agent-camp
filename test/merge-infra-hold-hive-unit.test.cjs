'use strict';
// Group of merge-infra-hold.test.cjs cases whose code path reaches git only through approvedMerge.ts
// (resolveBranchTip, patchIds, symbolic-ref): the hold-scan rows run on a memory HiveStore and a scripted git
// (setApprovedGit + hiveSeams fakeGitRunner), no disk, no process. Same inputs and assertions as the integration file,
// where `f.head()` reads the scripted repo head and a call guard asserts nothing merged. Cases that need
// mergePreflight / campTools.mergeBranch / push / a real node child stay in merge-infra-hold.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { limeApprovalFor, setApprovedGit } = loadTs('src/main/approvedMerge.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { memoryHiveStore, fakeGitRunner } = loadTs('src/main/hiveSeams.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const Q = '**Merge the feature?**\n\nIt adds the feature.';
const TOKENS_FIELD = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const TOKEN_REVIEW = loadTs('src/shared/closeFields.ts').tokensReviewText(TOKENS_FIELD);
const TIP = '0123456789abcdef0123456789abcdef01234567';
const TIP2 = 'fedcba9876543210fedcba9876543210fedcba98';
const BASE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const REPO = '/main-repo';
const WT = '/scratch/w1/MD-worker';
const MIN = 60e3;
const HOUR = 60 * MIN;
const MERGING = /ff-only|push|cherry-pick|rebase|worktree|checkout|switch|reset/;

/** A scripted target repo and worker branch: the tip moves with `state.tip` (a worker commit). */
function scriptedGit(state) {
  return fakeGitRunner([
    [/^rev-parse --verify -q refs\/heads\//, () => state.tip + '\n'],
    [/^rev-parse HEAD/, (c) => (c.cwd === WT ? state.tip : BASE) + '\n'],
    [/^symbolic-ref/, TARGET + '\n'],
    [/^log -p/, (c) => `commit ${c.args.find((a) => a.includes('..')).split('..')[1]}\n+patch of that head\n`],
    [/^patch-id/, (c) => `pid-${String(c.input).match(/commit (\w+)/)?.[1]} c0\n`]
  ]);
}

async function floor(t, { action = {}, card = {} } = {}) {
  const state = { tip: TIP };
  const git = scriptedGit(state);
  t.after(setApprovedGit(git));
  const store = memoryHiveStore();
  const hive = new HiveManager(() => '/floor');
  hive.setStore(store);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: '/floor', isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: '/floor' });
  hive.setFfMergeDeps({ repos: { GT: '/floor/no-gt', HoHo: '/floor/no-hoho' }, git });
  hive.setApprovedMergeDeps({ scratchRoot: '/scratch', cleanup: () => false });
  const approveAction = { type: 'merge', repo: REPO, worktree: WT, branch: BRANCH, target: TARGET, head: state.tip, q: Q, tokensAtAsk: card.tokens ?? TOKENS_FIELD, ...action };
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }], dependsOn: [],
    createdAt: '2026-11-12T00:00:00Z', brief: 'feature built on w1/feature', notes: 'worker done\nawaiting boss merge', result: TOKEN_REVIEW, tokens: TOKENS_FIELD,
    humanQA: [{ q: Q, askedAt: '2026-11-12T00:00:00Z' }], approveAction, ...card
  }]);
  const get = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const head = () => git(REPO, ['rev-parse', 'HEAD']).stdout.trim();
  const bossMail = () => hive.inbox('god-1').filter((m) => m.from !== 'w1');
  const idle = () => hive.approvedRunsIdle();
  const noMerge = () => assert.deepEqual(git.calls.filter((c) => MERGING.test(c.args.join(' '))), [], 'no merge-side git call');
  return { hive, state, git, get, head, bossMail, idle, noMerge };
}

const hold = (f) => f.get().approveAction?.infraHold;
const dropRows = (f) => f.hive.logTail(500).filter((e) => e.kind === 'merge-infra-hold-dropped');
const tipOf = (f) => f.git(WT, ['rev-parse', 'HEAD']).stdout.trim();
const scan = async (f, at = Date.now()) => { await f.hive.retryInfraHolds(at); await f.idle(); await f.idle(); };

function seedHold(f, h = {}, card = {}) {
  const now = Date.now();
  const answeredAt = new Date(now - 30 * MIN).toISOString();
  const tip = tipOf(f);
  const action = f.get().approveAction;
  const limeApproval = limeApprovalFor({ ...action, head: tip }, answeredAt, 'same');
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
    ...x,
    humanQA: x.humanQA.map((e) => (e.q === Q ? { ...e, a: 'good', answeredAt } : e)),
    limeApproval,
    approveAction: { ...action, head: tip, infraHold: {
      cause: 'target-repo', kind: 'exception', reason: 'fixture', head: tip,
      firstAt: new Date(now - 10 * MIN).toISOString(), lastAt: new Date(now - 10 * MIN).toISOString(),
      attempts: 1, nextAt: new Date(now - MIN).toISOString(), ...h } },
    ...card
  }));
  return tip;
}

test("retry waits for nextAt: fails if attempts moves", async (t) => {
  const f = await floor(t);
  seedHold(f, { nextAt: new Date(Date.now() + 30 * MIN).toISOString(), attempts: 2 });
  const before = f.head();
  await scan(f);
  assert.equal(hold(f).attempts, 2);
  assert.equal(f.head(), before);
  f.noMerge();
});

test("busy repo skip is not an attempt and sends no busy mail: fails if attempts moves or busy mail sent", async (t) => {
  const f = await floor(t);
  seedHold(f, { attempts: 2 });
  f.hive.approvedRuns.set(REPO, { cardId: 'other', settled: new Promise(() => {}) });
  const nextAt = hold(f).nextAt;
  await f.hive.retryInfraHolds(Date.now());
  assert.equal(hold(f).attempts, 2);
  assert.equal(hold(f).nextAt, nextAt);
  assert.equal(f.bossMail().length, 0);
  f.noMerge();
});

test("age cap fires while the repo stays busy: fails if mails !== 1 Boss exception or infraHold present after the scan", async (t) => {
  const f = await floor(t);
  seedHold(f, { attempts: 3, firstAt: new Date(Date.now() - 48 * HOUR - MIN).toISOString() });
  f.hive.approvedRuns.set(REPO, { cardId: 'other', settled: new Promise(() => {}) });
  await f.hive.retryInfraHolds(Date.now());
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.equal(f.bossMail().length, 1, 'one Boss exception');
  f.noMerge();
});

test("age cap fires while the review stays unrunnable: same", async (t) => {
  const f = await floor(t);
  const tip = seedHold(f, { attempts: 3, kind: 'review-wait', cause: 'review-service', firstAt: new Date(Date.now() - 48 * HOUR - MIN).toISOString() });
  f.hive.unrunnableReviews.set('c', { head: tip, action: f.get().approveAction, answer: 'good', at: Date.now(), running: true });
  await f.hive.retryInfraHolds(Date.now());
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.equal(f.bossMail().length, 1, 'one Boss exception');
  f.noMerge();
});

test("uncovered head change drops the hold and tells the Boss once: fails if target moved, approveAction kept, no card note, or Boss mails !== 1 (a second scan sends none)", async (t) => {
  const f = await floor(t);
  seedHold(f);
  f.state.tip = TIP2; // the worker commits src/more.txt: a new tip with a patch the approval does not cover
  const before = f.head();
  await scan(f);
  assert.equal(f.head(), before, 'target did not move');
  assert.equal(f.get().approveAction, undefined);
  assert.match(String(f.get().notes), /head moved|new commits/i, 'card note names why');
  assert.equal(dropRows(f).length, 1);
  assert.equal(dropRows(f)[0].why, 'head-moved');
  assert.equal(f.bossMail().length, 1);
  await scan(f);
  assert.equal(f.bossMail().length, 1, 'a second scan sends none');
  f.noMerge();
});

test("declined approval drops the hold, card left where the decline put it: fails if target moved, approveAction kept, no card note, or a second mail beyond the decline handler's", async (t) => {
  const f = await floor(t);
  seedHold(f);
  const Q2 = '**Merge it after all?**';
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
    ...x, humanQA: [...x.humanQA, { q: Q2, askedAt: new Date(Date.now() - 5 * MIN).toISOString(), a: 'no, hold off', answeredAt: new Date(Date.now() - 4 * MIN).toISOString() }]
  }));
  const mails = f.bossMail().length;
  const before = f.head();
  await scan(f);
  assert.equal(f.head(), before);
  assert.equal(f.get().approveAction, undefined);
  assert.ok(String(f.get().notes).length > 0 && /declin|supersed/i.test(String(f.get().notes)), 'card note');
  assert.equal(f.bossMail().length, mails, 'no mail beyond the decline handler');
  f.noMerge();
});

async function clearAndScan(t, body) {
  const f = await floor(t);
  seedHold(f);
  const p = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: f.hive.tasks().tasks, now: new Date().toISOString(), body: { id: 'c', ...body } });
  assert.equal(p.ok, true, p.reason);
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : { ...x, ...p.patch }));
  assert.equal(f.get().approveAction?.infraHold, undefined, 'hold dropped');
  const before = f.head();
  await scan(f);
  assert.equal(f.head(), before, 'scan does not merge');
  f.noMerge();
}
test("rework clears the hold; scan skips: fails if scan calls mergeApprovedCard", (t) => clearAndScan(t, { status: 'todo', approveAction: null, notesAppend: 'rework' }));
test("close clears the hold; scan skips: same", (t) => clearAndScan(t, { status: 'done', merge: false, tokens: TOKENS_FIELD }));
test("Boss clear drops the hold: same", (t) => clearAndScan(t, { approveAction: null }));

test("age cap alone ends in one Boss exception: fails if any git call or mails !== 1", async (t) => {
  const f = await floor(t);
  seedHold(f, { attempts: 3, firstAt: new Date(Date.now() - 48 * HOUR - MIN).toISOString() });
  const before = f.head();
  await scan(f);
  assert.equal(f.head(), before, 'no retry past the age cap');
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.equal(f.bossMail().length, 1);
  f.noMerge();
});

test("cap waits while this card's own test run is in flight: fails if capped, mailed or approveAction cleared before the run settles", async (t) => {
  const f = await floor(t);
  const old = new Date(Date.now() - 49 * HOUR).toISOString();
  seedHold(f, { kind: 'tests-pending', cause: 'test-run', attempts: 48, firstAt: old });
  f.hive.approvedRuns.set(REPO, { cardId: 'c', settled: new Promise(() => {}) });
  await f.hive.retryInfraHolds(Date.now());
  assert.ok(f.get().approveAction, 'approval kept while the run is in flight');
  assert.ok(hold(f), 'hold kept');
  assert.equal(f.bossMail().length, 0);
  f.hive.approvedRuns.delete(REPO);
  await f.hive.retryInfraHolds(Date.now());
  assert.equal(f.get().approveAction, undefined, 'cap applies once the run settled');
  assert.equal(f.bossMail().length, 1);
  f.noMerge();
});
