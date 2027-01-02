'use strict';
// Card camp-held-ask-released-over-send-back, from task-20261222144123-688 on 2026-12-28: at 06:15:29 CST the merge review
// sent the card back, at 06:17:34 the reviewer's two fixes for the same head were dropped ("this head was sent back"), and
// at 06:17:54 a clean merge review of a newer commit put the held merge ask on ASK ME with no reviewer accept.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { sendBackCount } = loadTs('src/main/symptomHold.ts');
const { acceptedHeadOf } = loadTs('src/main/acceptLanded.ts');

const { HiveManager } = loadTs('src/main/hive.ts');
const { setApprovedGit } = loadTs('src/main/approvedMerge.ts');
const { memoryHiveStore, fakeGitRunner } = loadTs('src/main/hiveSeams.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const Q = '**Merge the feature?**';
const TIP = 'bc56228' + 'a'.repeat(33);
const FIXED = '5bdbe22' + 'c'.repeat(33);
const REPO = '/main-repo';
const WT = '/scratch/w1/MD-worker';
const FIXES = [
  { where: 'a.ts:1', scenario: 'first scenario', expected: 'first expected' },
  { where: 'b.ts:2', scenario: 'second scenario', expected: 'second expected' }
];
const SEND_BACK = { card: 'c', head: TIP, verdict: 'send_back', fixes: FIXES, leftovers: [], coverage: [] };

async function floor(t, { reviewer = true, card = {} } = {}) {
  const repos = { cur: TIP };
  const git = fakeGitRunner([
    [/^rev-parse/, () => repos.cur + '\n'],
    // TIP is the only commit behind FIXED.
    [/^merge-base --is-ancestor/, (cwd, args) => ({ status: args.join(' ').includes(`${TIP} ${FIXED}`) ? 0 : 1 })]
  ]);
  t.after(setApprovedGit(git));
  const store = memoryHiveStore();
  const hive = new HiveManager(() => '/floor');
  hive.setStore(store);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: '/floor', isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: '/floor' });
  if (reviewer) await hive.ensureAgent({ id: 'rev', name: 'Reviewer', provider: 'claude', cwd: '/floor', role: 'Code Reviewer' });
  hive.setFfMergeDeps({ repos: { GT: '/floor/no-gt', HoHo: '/floor/no-hoho' }, git });
  hive.setApprovedMergeDeps({ scratchRoot: '/scratch', cleanup: () => false });
  const action = { type: 'merge', repo: REPO, worktree: WT, branch: BRANCH, target: TARGET, head: TIP };
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'todo', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }], dependsOn: [],
    createdAt: '2026-12-10T00:00:00Z', brief: 'feature on w1/feature',
    heldAsk: { entry: { q: Q, askedAt: '2026-12-28T12:10:20.000Z', askedBy: 'god-1' }, action, since: '2026-12-28T12:10:20.000Z', sentBackMark: '0:' },
    ...card
  }]);
  const status = { [TIP]: { state: 'blocking', blocking: ['null deref'] }, [FIXED]: { state: 'clean' } };
  hive.setMergeReviewer({ reviewStatus: (_r, head) => status[head] || { state: 'none' }, reviewBranch: async () => ({ ok: true, findings: [], blocking: [], nonBlocking: [], text: '' }) });
  const get = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const openAsks = () => (get().humanQA ?? []).filter((e) => !e.a && !e.dismissedAt);
  const drive = () => hive.driveHeldAsk('c');
  // The send-back leaves the card with no worker on it, as the capped card was.
  const newerCommit = () => { repos.cur = FIXED; hive.patchTask('c', { assignee: undefined }); };
  const accept = (head) => {
    const rc = { id: 'rc', reviewOf: { card: 'c', repo: REPO, worktree: WT, branch: BRANCH, target: TARGET, head, round: 2, sentBackMark: `${get().sendBacks ?? 0}:${get().sentBackHead?.at ?? ''}` } };
    hive.reviewAccept(get(), rc, { card: 'c', head, verdict: 'accept', fixes: [], leftovers: [], coverage: [{ step: 1, evidence: 'test/x.test.cjs' }] }, 'rev');
  };
  return { hive, get, openAsks, drive, newerCommit, accept };
}

test('a stored player-text finding that sends a held ask back can be kept by the Boss', async (t) => {
  const f = await floor(t);
  f.hive.mergeReviewer.openBlocking = () => [{ playerText: ['The frost remembers'] }];
  await f.drive();
  assert.deepEqual(f.get().playerTextFlagged, ['The frost remembers']);
});

test('a clean merge review of a newer commit does not release a held ask while the send-back has no accept', async (t) => {
  const f = await floor(t);
  await f.drive();
  assert.equal(f.get().sentBackHead?.head, TIP, 'the merge review sent the card back');
  f.newerCommit();
  await f.drive();
  assert.equal(f.openAsks().length, 0, 'nothing reaches ASK ME');
  assert.equal(f.get().heldAsk?.action.head, TIP, 'the ask stays held');
});

test('the held ask is released at once when a reviewer accepts the exact head', async (t) => {
  const f = await floor(t);
  await f.drive();
  f.newerCommit();
  f.accept(FIXED);
  assert.equal(f.get().reviewPassed?.head, FIXED);
  await f.drive();
  assert.equal(f.openAsks().length, 1);
  assert.equal(f.get().approveAction.head, FIXED);
  assert.equal(f.get().heldAsk, undefined);
});

test('an accept of another head does not release the held ask', async (t) => {
  const f = await floor(t);
  await f.drive();
  f.newerCommit();
  f.hive.patchTask('c', { reviewPassed: { repo: REPO, worktree: WT, branch: BRANCH, target: TARGET, head: 'd'.repeat(40) } });
  await f.drive();
  assert.equal(f.openAsks().length, 0);
});

test('with no reviewer on the floor a clean merge review still releases the ask: nobody could accept it', async (t) => {
  const f = await floor(t, { reviewer: false });
  await f.drive();
  f.newerCommit();
  await f.drive();
  assert.equal(f.openAsks().length, 1);
});

test('a small card sent back gets a review, so its held ask waits for the accept before releasing', async (t) => {
  const f = await floor(t, { card: { lane: 'small' } });
  await f.drive();
  f.newerCommit();
  await f.drive();
  assert.equal(f.openAsks().length, 0);
  f.accept(FIXED);
  await f.drive();
  assert.equal(f.openAsks().length, 1);
});

test('a small card with an open ~/.claude change is reviewed, so its sent-back ask waits for the accept', async (t) => {
  const f = await floor(t, { card: { lane: 'small', claudeChange: { route: 'review', head: 'e'.repeat(40), files: 'skills/x.md' } } });
  await f.drive();
  f.newerCommit();
  await f.drive();
  assert.equal(f.openAsks().length, 0);
  assert.equal(f.get().heldAsk?.action.head, TIP);
});

test('the held-ask mail of a blocked send-back names the reviewer accept the ask also waits for', async (t) => {
  const f = await floor(t);
  const sent = [];
  for (const name of ['routeMessage', 'applyRework']) {
    const real = f.hive[name].bind(f.hive);
    f.hive[name] = (...args) => { sent.push(args[args.length - 1].body ?? args[1]?.body); return real(...args); };
  }
  await f.drive();
  const held = sent.filter((body) => String(body).includes('held off ASK ME'));
  assert.equal(held.length, 2, 'the worker rework and the Boss notice');
  for (const body of held) assert.match(body, /reviewer accepts/);

});

test('the dropped fixes reach the worker start packet without counting a send-back', async (t) => {
  const f = await floor(t);
  await f.drive();
  f.hive.patchTask('c', { reviewHistory: [{ verdict: 'accept', head: FIXED, repo: REPO, target: TARGET, at: new Date(Date.now() + 1000).toISOString() }] });
  const count = sendBackCount(f.get());
  const history = f.get().sendBackHistory;
  f.hive.reviewSendBack(f.get(), SEND_BACK, 'rev', TIP);
  assert.equal(sendBackCount(f.get()), count);
  assert.deepEqual(f.get().sendBackHistory, history, 'no entry added, latest send-back time unchanged');
  assert.equal(acceptedHeadOf(f.get())?.head, FIXED, 'the accept still stands');
  const meta = { id: 'w1', name: 'Worker', provider: 'claude' };
  const start = await f.hive.withStartPacket(meta, f.hive.startPrompt(meta, f.hive.agentDir('w1'), '/floor'), '/floor');
  assert.match(start.text, /first scenario[\s\S]*second scenario/);
});

test('the fixes of a reviewer report dropped for a sent-back head stay on the card for the worker', async (t) => {
  const f = await floor(t);
  await f.drive();
  const sends = f.get().sendBacks;
  f.hive.reviewSendBack(f.get(), SEND_BACK, 'rev', TIP);
  f.hive.reviewSendBack(f.get(), SEND_BACK, 'rev', TIP);
  const notes = String(f.get().notes);
  assert.equal(notes.split('second expected').length - 1, 1, 'kept once');
  assert.equal(f.get().sendBacks, sends, 'no second send-back is counted');
});
