'use strict';
// Card 776: the harness's send-back of a pool card nobody holds goes back to the pool like the Boss's, and a
// send-back that is still refused mails the Boss the findings. Same memory store and scripted git as
// merge-ask-final-3961-unit.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { approveReplyLine, setApprovedGit } = loadTs('src/main/approvedMerge.ts');
const { memoryHiveStore, fakeGitRunner } = loadTs('src/main/hiveSeams.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const Q = '**Merge the feature?**\n\nIt adds the feature.';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const TIP = '0123456789abcdef0123456789abcdef01234567';
const FIXED = 'fedcba9876543210fedcba9876543210fedcba98';
const REPO = '/main-repo';
const WT = '/scratch/w1/MD-worker';
const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

function fakeReviewer(status) {
  const calls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  return {
    calls, status, release: () => release(),
    reviewStatus: (_repo, head) => status[head] || { state: 'none' },
    reviewBranch: async (o) => { calls.push(o.head); await gate; return { ok: true, head: o.head, findings: [], blocking: [], nonBlocking: [], text: '' }; }
  };
}

async function floor(t, card = {}) {
  const repos = { tip: () => repos.cur, cur: TIP, commit: () => { repos.cur = FIXED; } };
  const git = fakeGitRunner([
    [/^rev-parse/, () => repos.cur + '\n'],
    [/^merge-base --is-ancestor/, { status: 0 }]
  ]);
  t.after(setApprovedGit(git));
  const store = memoryHiveStore();
  const hive = new HiveManager(() => '/floor');
  hive.setStore(store);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: '/floor', isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: '/floor' });
  hive.setFfMergeDeps({ repos: { GT: '/floor/no-gt', HoHo: '/floor/no-hoho' }, git });
  hive.setApprovedMergeDeps({ scratchRoot: '/scratch', cleanup: () => false });
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'todo', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }], dependsOn: [],
    createdAt: '2026-12-10T00:00:00Z', brief: 'feature on w1/feature', notes: 'worker done', tokens: TOKENS, ...card
  }]);
  const get = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const openAsks = () => (get().humanQA ?? []).filter((e) => !e.a && !e.dismissedAt);
  // The Boss's ask_lime on_approve, as it reaches the harness (a task-patch in the Boss's outbox).
  const bossAsk = async (head) => {
    store.writeText('/floor/hive/agents/god-1/outbox/ask-1.json', JSON.stringify({
      to: 'harness', act: 'task-patch',
      body: { id: 'c', humanQAAppend: { q: `${Q}\n\n${approveReplyLine({ branch: BRANCH, target: TARGET, head })}` }, approveAction: { type: 'merge', repo: REPO, worktree: WT, branch: BRANCH, target: TARGET, head } }
    }));
    await hive.routeSettled();
  };
    return { hive, store, get, openAsks, bossAsk, repos };
}

const FINDING = 'null deref in feature.txt';
const UNOWNED = { assignee: '', assignment: 'pool' };

// The held ask's review finds a blocking issue on the asked head.
// `refusal` makes the send-back answer that reason, standing in for any cause.
async function blocked(t, card, refusal) {
  const f = await floor(t, card);
  const tip = f.repos.tip();
  const rv = fakeReviewer({});
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(tip);
  if (refusal) f.hive.applyRework = () => ({ ok: false, id: 'c', reason: refusal });
  rv.status[tip] = { state: 'blocking', blocking: [FINDING] };
  const again = async () => { await f.hive.sweepHeldAsks(0); await settle(); };
  await again();
  const bossMail = () => f.store.readdir('/floor/hive/agents/god-1/inbox')
    .filter((n) => n.endsWith('.json'))
    .map((n) => JSON.parse(f.store.readText('/floor/hive/agents/god-1/inbox/' + n)))
    .filter((m) => !m.digest && JSON.stringify(m).includes(FINDING));
  return { ...f, rv, tip, again, bossMail };
}

for (const [name, card] of [['no author or hint', UNOWNED], ['a preferred worker', { ...UNOWNED, preferredAssignee: 'w1' }]]) {
  test('held ask, blocking review, unowned pool card with ' + name + ': back to the pool with the findings', async (t) => {
    const f = await blocked(t, card);
    const c = f.get();
    assert.equal(c.status, 'todo');
    assert.equal(c.assignee, '');
    assert.equal(c.preferredAssignee, card.preferredAssignee);
    assert.match(c.brief ?? '', new RegExp(FINDING));
    assert.equal(c.sendBacks, 1);
    assert.equal(c.sendBackHistory.length, 1);
    assert.equal(f.bossMail().length, 0, 'no new mail in the normal case');
    assert.equal(f.openAsks().length, 0);

    f.repos.commit();
    f.rv.status[f.repos.tip()] = { state: 'clean' };
    await f.again();
    assert.equal(f.openAsks().length, 1, 'a new clean head releases the ask');
    assert.equal(f.get().approveAction.head, f.repos.tip());
  });
}

test('held ask, blocking review, owned card: goes to that worker', async (t) => {
  const f = await blocked(t, { assignee: 'w1', assignment: undefined });
  assert.equal(f.get().assignee, 'w1');
  assert.match(f.get().brief ?? '', new RegExp(FINDING));
  assert.equal(f.get().sendBacks, 1);
  assert.equal(f.bossMail().length, 0);
});

test('a refused send-back mails the Boss the findings once per head', async (t) => {
  const f = await blocked(t, UNOWNED, 'the ledger changed under the rework');
  await f.again();
  assert.equal(f.get().sendBacks, undefined);
  assert.equal(f.bossMail().length, 1);
  assert.match(JSON.stringify(f.bossMail()[0]), /the ledger changed/, 'the mail says why it was refused');
});

test('a send-back refused by the send-back cap sends the cap mail only', async (t) => {
  const f = await blocked(t, { ...UNOWNED, sendBacks: 2, sendBackHistory: [] });
  assert.equal(f.bossMail().length, 1);
  assert.match(JSON.stringify(f.bossMail()[0]), /held after 2 send-backs/);
});

test('landed-commit findings on an unowned pool card return it to the pool', async (t) => {
  const f = await floor(t, UNOWNED);
  assert.equal(f.hive.sendBackForLandedFindings(f.get(), [{ id: 'F1', text: FINDING }]), true);
  assert.equal(f.get().status, 'todo');
  assert.equal(f.get().assignee, '');
  assert.match(f.get().brief ?? '', new RegExp(FINDING));
});
