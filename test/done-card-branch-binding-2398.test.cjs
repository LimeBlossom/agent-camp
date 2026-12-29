'use strict';

/**
 * Card task-20261208094245-2398: a worker's done naming one card was bound to its other card and held for merge there.
 * Live case 12-08 03:39 CST: Charmander's done (subject "173300 done for merge: ...", body "Branch
 * charmander/snip-20261202-173300, head e8775c4c1") was bound to wwr-junk-wasteland-view, the card its fresh session had
 * been started on, because the session's card outranked the card number the subject named. The harness auto-blocked the
 * wasteland card, asked for its review and held charmander/wwr-junk-wasteland-view for Lime's approval.
 *
 * The rules these tests pin:
 *  1. A card the done names (typed cardId, full id, or its number in the subject) outranks the session's card. A card
 *     number names a card that is not open (blocked, awaiting the resend) only when the done's branch confirms it.
 *  2. The done's branch claim ("branch <name>") is checked against the bound card: a claim that is another of the
 *     sender's cards' branches, with none that is the bound card's, refuses the done back to the worker naming both
 *     cards. A card number that disagrees with the session's card, with no branch to settle it, is refused too.
 *  3. The merge refuses when the done claims a branch in the sender's own namespace other than the branch it would merge.
 *  4. The held-merge text names the card and how the done was bound to it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { resolveDoneCard, describeDoneBinding } = loadTs('src/main/doneCard.ts');
const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const W = 'charmander-mv1d931e';
const A = 'snip-20261202-173300';
const B = 'wwr-junk-wasteland-view';
const A_BRANCH = `charmander/${A}`;
const B_BRANCH = `charmander/${B}`;
const A_ROUND_2 = `${A_BRANCH}-r2`;
const ROSTER = [{ id: W, name: 'Charmander' }];
const GREEN = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';

const card = (id, status, over = {}) => ({
  id, title: id, assignee: W, status, project: 'WWR', brief: 'b', dependsOn: [], createdAt: '2026-12-08T00:00:00Z',
  steps: [{ title: 'work', kind: 'code' }], ...over
});
/** The live done, condensed: its subject names the card by number only, its body names the card's branch. */
const incidentDone = (over = {}) => ({
  act: 'done', to: 'boss',
  subject: '173300 done for merge: units seated on their row top (135 passed, 0 failed)',
  body: `${A} done for merge. Branch ${A_BRANCH}, head e8775c4c1 (worktree /wt/GravityTactics-Charmander).\n\n${GREEN}`,
  ...over
});

// ---- 1. the card the done names outranks the session's card ----------------------------------------------------

for (const [aStatus, bStatus] of [['blocked', 'todo'], ['doing', 'todo'], ['todo', 'doing'], ['doing', 'doing']]) {
  test(`a done naming card A by number and branch A is bound to A (${aStatus}), never the session's card B (${bStatus})`, () => {
    const r = resolveDoneCard(W, incidentDone(), [card(A, aStatus), card(B, bStatus)], [B]);
    assert.equal(r.card?.id, A, r.card ? `bound to ${r.card.id} via ${r.via}` : r.reason);
    assert.equal(r.via, 'named');
  });
}

test('a branch claim ending a sentence still confirms the card its subject numbers', () => {
  const done = incidentDone({ body: `Units now sit on their row top; the fix is on branch ${A_BRANCH}.\n${GREEN}` });
  const r = resolveDoneCard(W, done, [card(A, 'blocked'), card(B, 'todo')], [B]);
  assert.equal(r.card?.id, A, r.card ? `bound to ${r.card.id} via ${r.via}` : r.reason);
});

test('guard: a full card id in the subject still binds that card over the session card', () => {
  const r = resolveDoneCard(W, incidentDone({ subject: `${A} done for merge` }), [card(A, 'doing'), card(B, 'todo')], [B]);
  assert.equal(r.card?.id, A);
  assert.equal(r.via, 'named');
});

test('a branch outside the sender\'s cards (the merge target) is not a mismatch', () => {
  const done = incidentDone({ body: `Branch ${A_BRANCH}, rebased onto branch lime/local.\n${GREEN}` });
  const r = resolveDoneCard(W, done, [card(A, 'doing'), card(B, 'todo')], [B]);
  assert.equal(r.card?.id, A, r.card ? `bound to ${r.card.id}` : r.reason);
});

test('a done naming its own branch and, in passing, another card\'s branch is still bound to its card', () => {
  const done = incidentDone({ body: `Branch ${A_BRANCH}, head e8775c4c1. Built on branch ${B_BRANCH}, which merged first.\n${GREEN}` });
  const r = resolveDoneCard(W, done, [card(A, 'doing'), card(B, 'todo')], [B]);
  assert.equal(r.card?.id, A, r.card ? `bound to ${r.card.id}` : r.reason);
});

// ---- 2. a mismatch is refused loudly, never guessed -------------------------------------------------------------

const assertRefusedNaming = (r, ...names) => {
  assert.equal(r.card, null, r.card ? `bound to ${r.card.id} via ${r.via}` : '');
  for (const n of names) assert.ok(r.reason.includes(n), `the refusal names ${n}: ${r.reason}`);
};

test('a done that names no card but claims card A\'s branch is refused, not bound to the session card B', () => {
  const r = resolveDoneCard(W, incidentDone({ subject: 'done for merge: units seated on their row top' }), [card(A, 'blocked'), card(B, 'todo')], [B]);
  assertRefusedNaming(r, A, B, A_BRANCH);
});

test('a done whose subject names card B but whose branch is card A\'s is refused naming both', () => {
  const r = resolveDoneCard(W, incidentDone({ subject: `${B} done for merge` }), [card(A, 'doing'), card(B, 'doing')], []);
  assertRefusedNaming(r, A, B, A_BRANCH);
});

test('a typed cardId B with card A\'s branch is refused naming both', () => {
  const r = resolveDoneCard(W, incidentDone({ cardId: B }), [card(A, 'doing'), card(B, 'doing')], []);
  assertRefusedNaming(r, A, B, A_BRANCH);
});

test('a card B whose typed branch the done claims counts as B\'s, whatever its name', () => {
  const typedB = 'charmander/wasteland-backdrop';
  const done = incidentDone({ subject: `${A} done for merge`, body: `Branch ${typedB}, head e8775c4c1.\n${GREEN}` });
  const r = resolveDoneCard(W, done, [card(A, 'doing'), card(B, 'todo', { branch: typedB })], []);
  assertRefusedNaming(r, A, B, typedB);
});

test('a card number in the subject that disagrees with the session card, with no branch to settle it, is refused', () => {
  const done = incidentDone({ body: `Units sit on their row top.\n${GREEN}` });
  const r = resolveDoneCard(W, done, [card(A, 'doing'), card(B, 'todo')], [B]);
  assertRefusedNaming(r, A, B);
});

test('the live done without its branch line (card A blocked, awaiting the resend) is refused, not bound to B', () => {
  const done = incidentDone({ body: `Units sit on their row top.\n${GREEN}` });
  const r = resolveDoneCard(W, done, [card(A, 'blocked'), card(B, 'todo')], [B]);
  assertRefusedNaming(r, A, B);
});

// ---- 3. the merge checks the branch it picks against the branch the done claims ----------------------------------

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

/** A GT repo on master with one commit on each of the worker's branches, as the live tree had them. */
function makeRepo(t, branches = [A_BRANCH, B_BRANCH]) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-2398-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'gt');
  git('init', '-q', '-b', 'master', repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git('-C', repo, 'add', 'base.txt');
  git('-C', repo, 'commit', '-qm', 'base');
  for (const b of branches) {
    git('-C', repo, 'checkout', '-q', '-b', b, 'master');
    const f = `${b.replace(/[^a-z0-9]+/gi, '-')}.txt`;
    fs.writeFileSync(path.join(repo, f), `${b}\n`);
    git('-C', repo, 'add', f);
    git('-C', repo, 'commit', '-qm', b);
  }
  git('-C', repo, 'checkout', '-q', 'master');
  return { tmp, repo, deps: { repos: { GT: repo, HoHo: '', Camp: '' } } };
}

test('the live done reaches the approval hold on card A and card A\'s branch, not B\'s', (t) => {
  const { repo, deps } = makeRepo(t);
  const before = git('-C', repo, 'rev-parse', 'master');
  const tasks = [card(A, 'blocked', { approvalRequired: true }), card(B, 'todo', { approvalRequired: true })];
  const out = handleHarnessFfMerge(W, incidentDone(), tasks, deps, ROSTER, false, undefined, false, undefined, [B]);
  assert.equal(out?.cardId, A, JSON.stringify(out));
  assert.equal(out.branch, A_BRANCH);
  assert.equal(out.reason, 'approval pending');
  assert.equal(git('-C', repo, 'rev-parse', 'master'), before, 'nothing merged');
});

test('a done claiming a branch of the worker\'s own that is not the one the merge would pick is refused naming both', (t) => {
  const { repo, deps } = makeRepo(t, [A_BRANCH, A_ROUND_2, B_BRANCH]);
  const before = git('-C', repo, 'rev-parse', 'master');
  const done = incidentDone({ cardId: A, body: `Round 2. Branch ${A_ROUND_2}, head e8775c4c1.\n${GREEN}` });
  const tasks = [card(A, 'doing', { approvalRequired: true }), card(B, 'todo')];
  const out = handleHarnessFfMerge(W, done, tasks, deps, ROSTER, false, undefined, false, undefined, [B]);
  assert.equal(out?.refused, true, JSON.stringify(out));
  assert.equal(out.cardId, A);
  assert.ok(out.reason.includes(A_ROUND_2) && out.reason.includes(A_BRANCH), `the refusal names both branches: ${out.reason}`);
  assert.equal(git('-C', repo, 'rev-parse', 'master'), before, 'nothing merged');
});

// ---- 4. the binding shows in the held-merge text ------------------------------------------------------------------

test('describeDoneBinding names the card and how the done reached it', () => {
  assert.equal(describeDoneBinding({ card: { id: 'c1' }, via: 'typed' }), 'card c1 (bound by its typed cardId)');
  assert.equal(describeDoneBinding({ card: { id: 'c1' }, via: 'named' }), 'card c1 (bound by the card the done names)');
  assert.equal(describeDoneBinding({ card: { id: 'c1' }, via: 'wake' }), 'card c1 (bound by the card its session ran on)');
  assert.equal(describeDoneBinding({ card: { id: 'c1' }, via: 'sole' }), "card c1 (bound by the sender's only open card)");
});

// ---- through the outbox: the live case end to end -----------------------------------------------------------------

async function hiveWith(t, tasks) {
  const { tmp, repo } = makeRepo(t);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: W, name: 'Charmander', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { GT: repo, HoHo: '', Camp: '' } });
  hive.writeTasks(tasks);
  // The fresh session was started on card B, as the live one was.
  hive.setWakeCardsOf((id) => (id === W ? [B] : []));
  const send = (name, msg) => fs.writeFileSync(path.join(home, 'hive', 'agents', W, 'outbox', name), JSON.stringify(msg));
  return { hive, repo, send };
}

const liveTasks = () => [
  card(A, 'blocked', { approvalRequired: true, notes: 'awaiting boss merge' }),
  card(B, 'todo', { approvalRequired: true, notes: 'backlog' })
];

test('through the outbox: the live done is held on card A, names the binding, and leaves card B alone', async (t) => {
  const { hive, repo, send } = await hiveWith(t, liveTasks());
  const before = git('-C', repo, 'rev-parse', 'master');
  send('live-done.json', incidentDone());
  await hive.routeSettled();
  const b = hive.tasks().tasks.find((x) => x.id === B);
  assert.equal(b.status, 'todo', 'card B is not auto-blocked');
  assert.equal(b.review, undefined, 'card B gets no review request');
  assert.equal(b.notes, 'backlog');
  const mine = hive.inbox('god-1').filter((m) => m.cardId === A);
  assert.equal(mine.length, 1, 'one mail holds the done and the reason it is held');
  const done = mine[0];
  assert.match(done.body, /Done from /, 'the done rides in it');
  assert.match(done.body, new RegExp(`Auto-merge held for ${A_BRANCH} on card ${A} \\(bound by the card the done names\\): approval pending`));
  assert.ok(!done.body.includes(B_BRANCH), 'card B\'s branch is nowhere in the held text');
  assert.equal(git('-C', repo, 'rev-parse', 'master'), before, 'nothing merged');
});

test('through the outbox: a done whose branch disagrees with the session card is refused back to the worker, naming both', async (t) => {
  const { hive, repo, send } = await hiveWith(t, liveTasks());
  const before = git('-C', repo, 'rev-parse', 'master');
  send('mismatch-done.json', incidentDone({ subject: 'done for merge: units seated on their row top' }));
  await hive.routeSettled();
  const b = hive.tasks().tasks.find((x) => x.id === B);
  assert.equal(b.status, 'todo');
  assert.equal(b.review, undefined);
  assert.equal(b.notes, 'backlog');
  assert.equal(hive.inbox('god-1').filter((m) => m.act === 'done').length, 0, 'the Boss is not handed a done to guess about');
  const back = hive.inbox(W).find((m) => m.from === 'harness' && /refused/i.test(m.subject));
  assert.ok(back, 'the worker is told at once');
  for (const n of [A, B, A_BRANCH]) assert.ok(back.body.includes(n), `the refusal names ${n}: ${back.body}`);
  assert.equal(git('-C', repo, 'rev-parse', 'master'), before, 'nothing merged');
});
