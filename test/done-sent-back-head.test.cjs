'use strict';

// Card 2450: a send-back (a rework mail or a Boss/reviewer status patch) records the live head of the card's work; a
// later done at that head or an ancestor of it is refused with one mail to the worker, not merged.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });

const CARD = 'wt-sentback-done';
const WORKER = 'bulbasaur';
const BRANCH = 'bulbasaur/wt-sentback-done';

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
}
function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}


async function floor(t, { branchOnly = false, reviewerSeat = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-sentback-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'bulbasaur-wt');
  fs.mkdirSync(home, { recursive: true });
  git(root, 'init', '-q', '-b', 'main', repo);
  put(repo, 'a.txt', 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'main');
  put(wt, 'src/b.ts', 'export const b = 1;');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'work');
  const head = git(wt, 'rev-parse', 'HEAD');
  const hive = new HiveManager(() => home);
  if (branchOnly) hive.setFfMergeDeps({ repos: { GT: repo } });
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'reviewer', name: 'Reviewer', provider: 'claude', cwd: home, ...(reviewerSeat ? { role: 'Code Reviewer' } : {}) });
  await hive.ensureAgent({ id: WORKER, name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: CARD, title: 'Sent back', assignee: WORKER, status: 'doing', project: 'WWR', dependsOn: [],
    createdAt: '2026-12-06T04:00:00.000Z', branch: BRANCH, ...(branchOnly ? { kind: 'research' } : {}),
    ...(branchOnly ? {} : { testsReady: { branch: BRANCH, worktree: wt, head, then: 'handoff', uncovered: 'none', declaredAt: '2026-12-06T03:00:00.000Z' } })
  }]);
  const sendDone = async (name) => {
    const outbox = path.join(home, 'hive', 'agents', WORKER, 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    fs.writeFileSync(path.join(outbox, name), JSON.stringify({ to: 'god', act: 'done', subject: CARD + ' done', body: 'ready for merge.', cardId: CARD }));
    await hive.routeSettled();
  };
  const sendBack = async (sender = 'god', extra = {}) => {
    const outbox = path.join(home, 'hive', 'agents', sender, 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    fs.writeFileSync(path.join(outbox, 'rework.json'), JSON.stringify({ to: WORKER, act: 'request', subject: 'fix three things', body: 'details', rework: CARD, escalate: false, ...extra }));
    await hive.routeSettled();
  };
  const logRows = (kind) => hive.logTail(500).filter((r) => r.kind === kind && r.id === CARD);
  const workerMail = () => {
    const dir = path.join(home, 'hive', 'agents', WORKER, 'inbox');
    if (!fs.existsSync(dir)) return '';
    return fs.readdirSync(dir, { recursive: true }).map((f) => {
      const p = path.join(dir, String(f));
      return fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : '';
    }).join('\n');
  };
  const card = () => hive.readLedger().find((c) => c.id === CARD);
  const statusSendBack = async (sender = 'god') => {
    hive.writeTasks(hive.readLedger().map((c) => (c.id === CARD ? { ...c, status: 'done' } : c)));
    const outbox = path.join(home, 'hive', 'agents', sender, 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    fs.writeFileSync(path.join(outbox, 'reopen.json'), JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: CARD, status: 'todo', notesAppend: 'reviewer: two fixes' } }));
    await hive.routeSettled();
  };
  const godMail = () => {
    const dir = path.join(home, 'hive', 'agents', 'god', 'inbox');
    if (!fs.existsSync(dir)) return '';
    return fs.readdirSync(dir, { recursive: true }).map((f) => { const p = path.join(dir, String(f)); return fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : ''; }).join('\n');
  };
  return { hive, godMail, repo, wt, head, sendDone, sendBack, statusSendBack, logRows, workerMail, card };
}

test('a send-back records the rejected head on the card', async (t) => {
  const f = await floor(t);
  await f.sendBack();
  assert.equal(f.card().sentBackHead?.head, f.head, JSON.stringify(f.hive.logTail(10)));
});

test('a done at the sent-back head is refused and the worker is mailed once', async (t) => {
  const f = await floor(t);
  await f.sendBack();
  await f.sendDone('done-same.json');
  const rows = f.logRows('done-refused-sent-back');
  assert.equal(rows.length, 1, JSON.stringify(f.hive.logTail(20)));
  assert.match(f.workerMail(), /sent back at .*send a done with the fixes/);
  assert.equal(f.logRows('auto-merge').length, 0);
});

test('a done at an ancestor of the sent-back head is refused too', async (t) => {
  const f = await floor(t);
  put(f.wt, 'src/c.ts', 'export const c = 1;');
  git(f.wt, 'add', '.');
  git(f.wt, 'commit', '-qm', 'more');
  await f.sendBack();
  git(f.wt, 'reset', '-q', '--hard', f.head);
  await f.sendDone('done-old.json');
  assert.equal(f.logRows('done-refused-sent-back').length, 1);
});

test('a done with a new head after the send-back takes the normal path', async (t) => {
  const f = await floor(t);
  await f.sendBack();
  put(f.wt, 'src/d.ts', 'export const d = 1;');
  git(f.wt, 'add', '.');
  git(f.wt, 'commit', '-qm', 'fixes');
  await f.sendDone('done-new.json');
  assert.deepEqual(f.logRows('done-refused-sent-back'), []);
  assert.doesNotMatch(f.workerMail(), /head was sent back/);
  const delivered = f.hive.logTail(100).filter((r) => r.kind === 'message' && r.act === 'done' && r.cardId === CARD);
  assert.equal(delivered.length, 1, JSON.stringify(f.hive.logTail(20)));
  // Card 795: the harness took the done over (auto-block, review wait), so it wakes no one.
  assert.deepEqual(delivered[0].delivered, []);
  assert.ok(f.hive.logTail(100).some((r) => r.kind === 'done-handled-by-harness' && r.cardId === CARD));
});

test('a done before any send-back is not refused', async (t) => {
  const f = await floor(t);
  await f.sendDone('done-first.json');
  assert.deepEqual(f.logRows('done-refused-sent-back'), []);
  assert.doesNotMatch(f.workerMail(), /head was sent back/);
});

test('a status send-back records the live head, not the stale testsReady head, and a done there is refused', async (t) => {
  const f = await floor(t);
  put(f.wt, 'src/e.ts', 'export const e = 1;');
  git(f.wt, 'add', '.');
  git(f.wt, 'commit', '-qm', 'committed after testsReady');
  const live = git(f.wt, 'rev-parse', 'HEAD');
  await f.statusSendBack();
  assert.equal(f.card().sentBackHead?.head, live, JSON.stringify(f.hive.logTail(20)));
  f.hive.writeTasks(f.hive.readLedger().map((c) => (c.id === CARD ? { ...c, status: 'doing' } : c)));
  await f.sendDone('done-after-status.json');
  assert.equal(f.logRows('done-refused-sent-back').length, 1, JSON.stringify(f.hive.logTail(20)));
  assert.equal(f.logRows('auto-merge').length, 0);
});

test('a reviewer rework send-back records the head, and a later new-head done is routed', async (t) => {
  const f = await floor(t);
  await f.sendBack('reviewer');
  assert.equal(f.card().sentBackHead?.head, f.head, JSON.stringify(f.hive.logTail(20)));
  assert.equal(f.card().sentBackHead?.by, 'reviewer');
  put(f.wt, 'src/f.ts', 'export const f = 1;');
  git(f.wt, 'add', '.');
  git(f.wt, 'commit', '-qm', 'reviewer fixes');
  f.hive.writeTasks(f.hive.readLedger().map((c) => (c.id === CARD ? { ...c, status: 'doing' } : c)));
  await f.sendDone('done-after-reviewer.json');
  assert.deepEqual(f.logRows('done-refused-sent-back'), []);
  const delivered = f.hive.logTail(100).filter((r) => r.kind === 'message' && r.act === 'done' && r.cardId === CARD);
  assert.equal(delivered.length, 1, JSON.stringify(f.hive.logTail(20)));
});

test('with a reviewer seat, a new-head done after a send-back opens a review card for the named reviewer, not the Boss', async (t) => {
  const f = await floor(t, { reviewerSeat: true });
  await f.sendBack();
  assert.equal(f.card().sentBackHead?.head, f.head, JSON.stringify(f.hive.logTail(20)));
  put(f.wt, 'src/g.ts', 'export const g = 1;');
  git(f.wt, 'add', '.');
  git(f.wt, 'commit', '-qm', 'fixes after send-back');
  await f.sendDone('done-to-reviewer.json');
  assert.deepEqual(f.logRows('done-refused-sent-back'), []);
  const opened = f.hive.logTail(200).filter((r) => r.kind === 'review-open' && r.id === CARD);
  assert.equal(opened.length, 1, JSON.stringify(f.hive.logTail(20)));
  assert.equal(opened[0].reviewer, 'reviewer');
  const rc = f.hive.readLedger().find((c) => c.id === opened[0].reviewCard);
  assert.equal(rc?.assignee, 'reviewer');
  assert.equal(rc?.reviewOf?.card, CARD);
  assert.equal(f.card().review?.by, 'reviewer');
  const toBoss = f.hive.logTail(200).filter((r) => r.kind === 'message' && r.act === 'done' && r.cardId === CARD);
  assert.deepEqual(toBoss, []);
});

test('a branch-only card with a newer head still accepts a done', async (t) => {
  const f = await floor(t, { branchOnly: true });
  await f.sendBack();
  assert.equal(f.card().sentBackHead?.head, f.head, JSON.stringify(f.hive.logTail(10)));
  put(f.wt, 'src/g.ts', 'export const g = 1;');
  git(f.wt, 'add', '.');
  git(f.wt, 'commit', '-qm', 'fixes after send-back');
  await f.sendDone('done-branch-newer.json');
  assert.deepEqual(f.logRows('done-refused-sent-back'), []);
  const delivered = f.hive.logTail(100).filter((r) => r.kind === 'message' && r.act === 'done' && r.cardId === CARD);
  assert.equal(delivered.length, 1, JSON.stringify(f.hive.logTail(20)));
});

test('a branch-only card whose worktree is gone falls back to the repo branch head', async (t) => {
  const f = await floor(t, { branchOnly: true });
  await f.sendBack();
  git(f.repo, 'worktree', 'remove', '--force', f.wt);
  await f.sendDone('done-repo-same.json');
  assert.equal(f.logRows('done-refused-sent-back').length, 1, JSON.stringify(f.hive.logTail(20)));
  assert.equal(f.logRows('auto-merge').length, 0);
  git(f.repo, 'checkout', '-q', BRANCH);
  put(f.repo, 'src/h.ts', 'export const h = 1;');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'newer on branch');
  await f.sendDone('done-repo-newer.json');
  assert.equal(f.logRows('done-refused-sent-back').length, 1, JSON.stringify(f.hive.logTail(20)));
});

test('a card with only a branch (no testsReady worktree) still refuses a done at the sent-back head', async (t) => {
  const f = await floor(t, { branchOnly: true });
  await f.sendBack();
  assert.equal(f.card().sentBackHead?.head, f.head, JSON.stringify(f.hive.logTail(10)));
  await f.sendDone('done-branch-only.json');
  assert.equal(f.logRows('done-refused-sent-back').length, 1, JSON.stringify(f.hive.logTail(20)));
  assert.equal(f.logRows('auto-merge').length, 0);
});

// A send-back can ask for no code change (task-20261221212535-lo6dtf: the same head was the right answer and its done was refused).
const NO_CHANGE = { noCodeChange: true };
const opens = (f) => f.hive.logTail(200).filter((r) => r.kind === 'review-open' && r.id === CARD);

test('noCodeChange: a done at the sent-back head opens a review, and an old accept at that head merges nothing', async (t) => {
  const f = await floor(t, { reviewerSeat: true });
  f.hive.setFfMergeDeps({ repos: { GT: f.repo, WWR: f.repo } });
  await f.sendBack('god', NO_CHANGE);
  assert.equal(f.card().sentBackHead?.head, f.head, JSON.stringify(f.hive.logTail(20)));
  assert.equal(f.card().sentBackHead?.noCodeChange, true);
  assert.match(String(f.card().brief), /No code change is needed/);
  const old = { repo: f.repo, worktree: f.wt, branch: BRANCH, target: 'main', head: f.head, step: 1 };
  f.hive.writeTasks(f.hive.readLedger().map((c) => (c.id === CARD ? { ...c, reviewPassed: old } : c)));
  await f.sendDone('done-same-no-change.json');
  assert.deepEqual(f.logRows('done-refused-sent-back'), []);
  assert.equal(opens(f).length, 1, JSON.stringify(f.hive.logTail(20)));
  assert.equal(f.hive.readLedger().find((c) => c.id === opens(f)[0].reviewCard)?.reviewOf?.head, f.head);
  assert.equal(f.card().reviewPassed ?? undefined, undefined, 'the accept from before the send-back is void');
  assert.equal(f.logRows('auto-merge').length, 0);
  assert.notEqual(f.card().status, 'done');
});

test('noCodeChange: a small-lane card at the sent-back head goes to review too', async (t) => {
  const f = await floor(t, { reviewerSeat: true });
  f.hive.setFfMergeDeps({ repos: { GT: f.repo, WWR: f.repo } });
  f.hive.writeTasks(f.hive.readLedger().map((c) => (c.id === CARD ? { ...c, lane: 'small' } : c)));
  await f.sendBack('god', NO_CHANGE);
  await f.sendDone('done-small.json');
  assert.equal(opens(f).length, 1, JSON.stringify(f.hive.logTail(20)));
});

test('a small card sent back normally gets a review on its next done', async (t) => {
  const f = await floor(t, { reviewerSeat: true });
  f.hive.setFfMergeDeps({ repos: { GT: f.repo, WWR: f.repo } });
  f.hive.writeTasks(f.hive.readLedger().map((c) => (c.id === CARD ? { ...c, lane: 'small' } : c)));
  await f.sendBack();
  assert.equal(f.card().sentBackHead?.noCodeChange, undefined);
  put(f.wt, 'src/d.ts', 'export const d = 1;');
  git(f.wt, 'add', '.');
  git(f.wt, 'commit', '-qm', 'fixes');
  await f.sendDone('done-small-plain.json');
  assert.equal(opens(f).length, 1, JSON.stringify(f.hive.logTail(20)));
});

test('a small card never sent back still skips the review', async (t) => {
  const f = await floor(t, { branchOnly: true, reviewerSeat: true });
  f.hive.setFfMergeDeps({ repos: { GT: f.repo, WWR: f.repo } });
  f.hive.writeTasks(f.hive.readLedger().map((c) => (c.id === CARD ? { ...c, lane: 'small' } : c)));
  await f.sendDone('done-small-never.json');
  assert.equal(f.card().sentBackHead, undefined);
  assert.equal(opens(f).length, 0, JSON.stringify(f.hive.logTail(20)));
});

test('noCodeChange: a done at an ancestor of the sent-back head is still refused', async (t) => {
  const f = await floor(t, { reviewerSeat: true });
  put(f.wt, 'src/c.ts', 'export const c = 1;');
  git(f.wt, 'add', '.');
  git(f.wt, 'commit', '-qm', 'more');
  await f.sendBack('god', NO_CHANGE);
  assert.equal(f.card().sentBackHead?.noCodeChange, true);
  git(f.wt, 'reset', '-q', '--hard', f.head);
  await f.sendDone('done-older.json');
  assert.equal(f.logRows('done-refused-sent-back').length, 1, JSON.stringify(f.hive.logTail(20)));
  assert.equal(opens(f).length, 0);
});

test('without noCodeChange the refusal says what to do when no code change was asked', async (t) => {
  const f = await floor(t);
  await f.sendBack();
  assert.equal(f.card().sentBackHead?.noCodeChange, undefined);
  await f.sendDone('done-same-plain.json');
  assert.equal(f.logRows('done-refused-sent-back').length, 1);
  assert.match(f.workerMail(), /asked for no code change.*noCodeChange true/);
});

test('a later normal send-back clears noCodeChange, by rework or by status patch', async (t) => {
  for (const again of ['sendBack', 'statusSendBack']) {
    const f = await floor(t, { reviewerSeat: true });
    await f.sendBack('god', NO_CHANGE);
    assert.equal(f.card().sentBackHead?.noCodeChange, true);
    await f[again]();
    assert.equal(f.card().sentBackHead?.head, f.head, again);
    assert.equal(f.card().sentBackHead?.noCodeChange, undefined, again);
    f.hive.writeTasks(f.hive.readLedger().map((c) => (c.id === CARD ? { ...c, status: 'doing' } : c)));
    await f.sendDone('done-after-normal.json');
    assert.equal(f.logRows('done-refused-sent-back').length, 1, `${again}: ${JSON.stringify(f.hive.logTail(20))}`);
    assert.equal(opens(f).length, 0, again);
  }
});

test('the review card heads at the branch the done names, not the card\'s stale branch (card lospmp)', async (t) => {
  const f = await floor(t, { reviewerSeat: true });
  f.hive.setFfMergeDeps({ repos: { GT: f.repo, WWR: f.repo } });
  const OLD = 'tepig/wt-sentback-done';
  const STALE_WT = path.join(f.repo, '..', 'old-worker-worktree');
  git(f.repo, 'branch', OLD, 'main');
  f.hive.writeTasks(f.hive.readLedger().map((c) => (c.id === CARD ? { ...c, branch: OLD, approvalRequired: true, testsReady: { ...c.testsReady, branch: OLD, worktree: STALE_WT } } : c)));
  const outbox = path.join(f.repo, '..', 'home', 'hive', 'agents', WORKER, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(outbox, 'done-named.json'), JSON.stringify({ to: 'god', act: 'done', subject: CARD + ' done', body: 'branch ' + BRANCH + ' ready for review.', cardId: CARD }));
  await f.hive.routeSettled();
  const opened = f.hive.logTail(200).filter((r) => r.kind === 'review-open' && r.id === CARD);
  assert.equal(opened.length, 1, JSON.stringify(f.hive.logTail(8).map((r) => [r.kind, r.reason ?? r.subject ?? ''])));
  const rc = f.hive.readLedger().find((c) => c.id === opened[0].reviewCard);
  assert.equal(rc?.reviewOf?.branch, BRANCH, JSON.stringify(rc?.reviewOf));
  assert.equal(rc?.reviewOf?.head, f.head);
  assert.notEqual(rc?.reviewOf?.worktree, STALE_WT, 'the old worker worktree belongs to the old branch');
});
