'use strict';

// camp-answered-approval-hold-stays: a hold that waits on Lime exists only while Lime still owes an answer, and a Boss
// edit that lifts nothing says so.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
require('../test-support/fixture-identity.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { cardPatchIds } = loadTs('src/main/approvedMerge.ts');

const ID = 'task-20261222210816-729';
const ASKED_AT = '2026-12-28T06:33:21.439Z';
const REVIEWER_ASK = '**An entry gate: send it to a reviewer?**\n\nWhy it needs you: Lime approved, but the harness did not merge.';
const COST = { adds: 'tool text', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const APPROVED_TOKENS = { net: 'higher', ...COST, limeApproval: 'good' };
const PLAIN_TOKENS = { net: 'same', ...COST };

function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(repo, file, content) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', `add ${file}`);
  return git(repo, 'rev-parse', 'HEAD');
}

/** Lime approved `feat`; the target then moved and `feat` was rebased, with `extra` committed on top when given. */
function repoAfterApproval(t, { tokens, extra }) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'answered-hold-repo-'));
  t.after(() => rmTree(repo));
  git(repo, 'init', '-q', '-b', 'lime/local');
  commit(repo, 'base.txt', 'base\n');
  git(repo, 'checkout', '-q', '-b', 'feat');
  const approved = commit(repo, 'feature.txt', 'feature\n');
  const limeApproval = { head: approved, patchIds: cardPatchIds(repo, 'lime/local', approved), answeredAt: '2026-12-28T06:02:43.445Z', net: tokens.net, repo, target: 'lime/local', branch: 'feat' };
  git(repo, 'checkout', '-q', 'lime/local');
  commit(repo, 'moved.txt', 'moved\n');
  git(repo, 'checkout', '-q', 'feat');
  git(repo, 'rebase', '-q', 'lime/local');
  if (extra) commit(repo, extra, 'export const wake = 1;\n');
  return { repo, head: git(repo, 'rev-parse', 'HEAD'), limeApproval };
}

function cardFor(r, tokens, extra = {}) {
  return {
    id: ID, title: 'An entry gate', description: 'Gate the entry.', status: 'doing', assignee: 'bulbasaur', project: 'PokeCamp', branch: 'feat', dependsOn: [],
    createdAt: '2026-12-22T21:08:16.661Z', tokens, limeApproval: r.limeApproval,
    humanQA: [{ q: REVIEWER_ASK, askedAt: ASKED_AT, askedBy: 'harness' }],
    ...extra
  };
}

async function floor(t, r, card) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'answered-hold-home-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.stopRouter?.();
  hive.writeTasks([card]);
  const replayed = [];
  hive.replayReviewedDone = (id) => replayed.push(id);
  const read = () => hive.tasks().tasks.find((x) => x.id === ID);
  const resolveLive = (extra = {}) => hive.applyTaskMessage('god', 'task-patch', { id: ID, triageResolved: true, ...extra });
  return { hive, card: read, replayed, resolveLive };
}

async function accept(t, opts) {
  const r = repoAfterApproval(t, opts);
  const { hive, card, replayed } = await floor(t, r, cardFor(r, opts.tokens, { review: { by: 'lime', requestedAt: ASKED_AT } }));
  const rc = { id: 'rc-1', reviewOf: { repo: r.repo, worktree: '', branch: 'feat', target: 'lime/local', head: r.head } };
  hive.reviewAccept(card(), rc, { card: ID, head: r.head, verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'ran' }], tokens: { net: opts.tokens.net, ...COST }, leftovers: [] }, 'sprigatito');
  return { card: card(), replayed };
}

test('an accepted rebase of what Lime approved writes no hold on Lime and goes to its merge', async (t) => {
  const { card, replayed } = await accept(t, { tokens: APPROVED_TOKENS });
  assert.equal(card.bossTriage, undefined);
  assert.deepEqual(replayed, [ID]);
  assert.ok(card.humanQA[0].dismissedAt, 'the reviewer ask the accept answered is withdrawn');
  assert.ok(card.humanQA[0].supersededBy, 'withdrawn by the harness, not dismissed by Lime');
});

test('an accepted head that changes what Lime approved is held', async (t) => {
  const { card, replayed } = await accept(t, { tokens: PLAIN_TOKENS, extra: 'src/main/wake.ts' });
  assert.ok(card.bossTriage, 'the hold is written');
  assert.deepEqual(replayed, []);
});

const passedFor = (r) => ({ repo: r.repo, worktree: '', branch: 'feat', target: 'lime/local', head: r.head, step: 1 });

function resolve(card) {
  return planTaskMessage({ act: 'task-patch', body: { id: ID, triageResolved: true }, sender: 'god', isBoss: true, bossId: 'god', tasks: [card], now: '2026-12-28T07:00:00.000Z' });
}
const LIME_HOLD = { at: '2026-12-28T06:40:45.000Z', reason: "the card needs Lime's approval", waitingOn: 'lime' };

test('triageResolved lifts a hold on Lime that his approval already answers', (t) => {
  const r = repoAfterApproval(t, { tokens: APPROVED_TOKENS });
  const p = resolve(cardFor(r, APPROVED_TOKENS, { bossTriage: LIME_HOLD, reviewPassed: passedFor(r) }));
  assert.equal(p.ok, true, p.reason);
  assert.ok('bossTriage' in p.patch && p.patch.bossTriage === undefined, 'the hold is lifted');
  assert.ok(p.patch.humanQA[0].supersededBy);
});

test('triageResolved on a hold Lime still has to answer is refused with what to do', (t) => {
  const r = repoAfterApproval(t, { tokens: PLAIN_TOKENS, extra: 'src/main/wake.ts' });
  for (const card of [cardFor(r, PLAIN_TOKENS, { bossTriage: LIME_HOLD }), cardFor(r, PLAIN_TOKENS, { bossTriage: LIME_HOLD, limeApproval: undefined })]) {
    const p = resolve(card);
    assert.equal(p.ok, false);
    assert.match(p.reason, /waits on Lime.*ask_lime.*on_approve/s);
  }
});

test('triageResolved without a review accept leaves the open reviewer ask and says what holds the card', async (t) => {
  const r = repoAfterApproval(t, { tokens: APPROVED_TOKENS });
  const f = await floor(t, r, cardFor(r, APPROVED_TOKENS, { status: 'todo', bossTriage: LIME_HOLD, review: { by: 'lime', requestedAt: ASKED_AT, handoff: 'no-reviewer' } }));
  const res = f.resolveLive();
  assert.equal(res.ok, false);
  assert.match(res.reason, /open question.*send it to a reviewer/s);
  assert.ok(f.card().bossTriage);
  assert.equal(f.card().humanQA[0].dismissedAt, undefined, 'nobody accepted the work');
});

test('lifting a hold with no accept and no open ask also ends the review wait on Lime', async (t) => {
  const r = repoAfterApproval(t, { tokens: APPROVED_TOKENS });
  const f = await floor(t, r, cardFor(r, APPROVED_TOKENS, { status: 'todo', humanQA: [], bossTriage: LIME_HOLD, review: { by: 'lime', requestedAt: ASKED_AT, handoff: 'no-reviewer' } }));
  assert.equal(f.resolveLive().ok, true);
  assert.equal(f.card().bossTriage, undefined);
  assert.equal(f.card().review, undefined, 'nothing else would ever claim the card');
  assert.deepEqual(f.replayed, []);
});

test('lifting the hold on accepted work sends it to its merge', async (t) => {
  const r = repoAfterApproval(t, { tokens: APPROVED_TOKENS });
  const f = await floor(t, r, cardFor(r, APPROVED_TOKENS, { bossTriage: LIME_HOLD, reviewPassed: passedFor(r) }));
  const res = f.resolveLive();
  assert.equal(res.ok, true, res.reason);
  assert.equal(f.card().bossTriage, undefined);
  assert.deepEqual(f.replayed, [ID]);
});

test('an approval that covers the work names the other open question, and withdrawing it in the same edit lifts the hold', async (t) => {
  const r = repoAfterApproval(t, { tokens: APPROVED_TOKENS });
  const humanQA = [{ q: 'Which colour?', askedAt: ASKED_AT, askedBy: 'god' }];
  const f = await floor(t, r, cardFor(r, APPROVED_TOKENS, { humanQA, bossTriage: LIME_HOLD, reviewPassed: passedFor(r) }));
  const res = f.resolveLive();
  assert.equal(res.ok, false);
  assert.match(res.reason, /open question.*Which colour\?/s);
  assert.doesNotMatch(res.reason, /on_approve/);
  const after = f.resolveLive({ withdrawAsk: { reason: 'settled' } });
  assert.equal(after.ok, true, after.reason);
  assert.equal(f.card().bossTriage, undefined);
  assert.deepEqual(f.replayed, [ID]);
});

test('withdrawing the other ask in the lift keeps the accepted work off the queue and sends it to its merge', async (t) => {
  const r = repoAfterApproval(t, { tokens: APPROVED_TOKENS });
  const humanQA = [{ q: 'Which colour?', askedAt: ASKED_AT, askedBy: 'god' }];
  const f = await floor(t, r, cardFor(r, APPROVED_TOKENS, { status: 'blocked', humanQA, bossTriage: LIME_HOLD, reviewPassed: passedFor(r) }));
  const res = f.resolveLive({ withdrawAsk: { reason: 'settled' } });
  assert.equal(res.ok, true, res.reason);
  assert.equal(f.card().bossTriage, undefined);
  assert.equal(f.card().status, 'blocked', 'no worker is started on work that is being merged');
  assert.deepEqual(f.replayed, [ID]);
});

test('a Boss status change does not strand accepted work held for Lime', async (t) => {
  const r = repoAfterApproval(t, { tokens: APPROVED_TOKENS });
  const f = await floor(t, r, cardFor(r, APPROVED_TOKENS, { status: 'blocked', humanQA: [], bossTriage: LIME_HOLD, reviewPassed: passedFor(r) }));
  for (const extra of [{ status: 'todo' }, { status: 'doing' }, { status: 'todo', triageResolved: undefined }]) {
    const res = f.resolveLive(extra);
    assert.equal(res.ok, false);
    assert.match(res.reason, /accepted work.*triageResolved.*without status.*rework/s);
  }
  assert.ok(f.card().bossTriage, 'the hold stays');
  assert.equal(f.card().status, 'blocked');
  assert.deepEqual(f.replayed, []);
});
