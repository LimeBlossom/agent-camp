'use strict';

// Card camp-done-at-tests-step-opens-review: a done sent at the testsReady head while the tests-to-implement checkpoint
// has not settled yet is refused with one line (the checkpoint restarts the worker for the implement step). It opens no
// review card and no merge review. After the checkpoint settles, and on handoff or coverage cards, a done routes as before.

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

const CARD = 'tests-step-done';
const WORKER = 'bulbasaur';
const BRANCH = 'bulbasaur/tests-step-done';

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
}
function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
function readAll(dir) {
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir, { recursive: true }).map((f) => {
    const p = path.join(dir, String(f));
    return fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : '';
  }).join('\n');
}

async function floor(t, { then = 'implement', checkpoint, kind, result } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-tests-step-'));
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
  put(wt, 'test/b.test.cjs', '// red by design\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'failing tests');
  const head = git(wt, 'rev-parse', 'HEAD');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'reviewer', name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: WORKER, name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: CARD, title: 'Tests step', assignee: WORKER, status: 'doing', project: 'WWR', dependsOn: [],
    createdAt: '2026-12-11T15:00:00.000Z', branch: BRANCH, ...(kind ? { kind } : {}), ...(result ? { result } : {}),
    testsReady: { branch: BRANCH, worktree: wt, head, then, uncovered: 'none', declaredAt: '2026-12-11T15:20:00.000Z' },
    ...(checkpoint ? { testsCheckpoint: { assignee: WORKER, head, ...checkpoint } } : {})
  }]);
  await hive.ensureAgent({ id: 'squirtle', name: 'Squirtle', provider: 'claude', cwd: home });
  const sendDone = async (name, from = WORKER) => {
    const outbox = path.join(home, 'hive', 'agents', from, 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    fs.writeFileSync(path.join(outbox, name), JSON.stringify({ to: 'god', act: 'done', subject: CARD + ' done', body: 'ready.', cardId: CARD, receiptId: 'edit-1183' }));
    await hive.routeSettled();
  };
  const commit = (rel) => {
    put(wt, rel, 'export const x = 1;\n');
    git(wt, 'add', '.');
    git(wt, 'commit', '-qm', 'implement');
  };
  // logTail can return a row twice while its append is being flushed (file tail plus the unwritten buffer): count distinct rows.
  const rows = (kind) => [...new Set(hive.logTail(500).filter((r) => r.kind === kind && (r.id === CARD || r.cardId === CARD || r.card === CARD)).map((r) => JSON.stringify(r)))];
  const reviewOpened = () => hive.logTail(500).some((r) => r.kind === 'review-open' || r.kind === 'done-to-reviewer');
  const workerMail = () => readAll(path.join(home, 'hive', 'agents', WORKER, 'inbox'));
  const godMail = () => readAll(path.join(home, 'hive', 'agents', 'god', 'inbox'));
  const inOutbox = (name, from = WORKER) => fs.existsSync(path.join(home, 'hive', 'agents', from, 'outbox', name));
  const IMPLEMENT = 'Checkpoint: failing tests committed; implementing on Bulbasaur\'s current model in a fresh session.';
  const settleRestart = async () => { hive.settleTestsCheckpoint(CARD, IMPLEMENT); await hive.routeSettled(); };
  return { hive, wt, head, sendDone, commit, rows, reviewOpened, workerMail, godMail, inOutbox, settleRestart };
}

test('a done at the testsReady head before the checkpoint settles opens no review and is refused once', async (t) => {
  const f = await floor(t);
  await f.sendDone('done-tests-step.json');
  // Card task-20261213-done-gate-tests-step: the done is held until the checkpoint settles; an implement restart refuses it.
  assert.equal(f.reviewOpened(), false);
  f.hive.settleTestsCheckpoint(CARD, 'Checkpoint: failing tests committed; implementing on Bulbasaur\'s current model in a fresh session.');
  await f.hive.routeSettled();
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), false, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 1, tail);
  assert.match(f.workerMail(), /still on the tests step/);
  assert.doesNotMatch(f.godMail(), /tests-step-done done/);
});

test('once the checkpoint settles, a done at a later head opens the review as before', async (t) => {
  const f = await floor(t);
  await f.sendDone('done-tests-step.json');
  f.hive.settleTestsCheckpoint(CARD, 'Checkpoint: failing tests committed; implementing on Bulbasaur\'s current model in a fresh session.', 'restart', f.head);
  await f.hive.routeSettled();
  f.commit('src/fix.ts');
  await f.sendDone('done-implemented.json');
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), true, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 1, tail);
});

test('a no-restart checkpoint on a red declared run still refuses a done at the tests head and opens no review', async (t) => {
  const f = await floor(t, { checkpoint: { state: 'done', outcome: 'no-restart', askedAt: '2026-12-11T15:21:00.000Z', resolvedAt: '2026-12-11T15:21:00.000Z' }, result: 'Failed 7, Passed 0' });
  await f.sendDone('done-red.json');
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), false, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 1, tail);
});

test('a done on a settled checkpoint is not refused', async (t) => {
  const f = await floor(t, { checkpoint: { state: 'done', askedAt: '2026-12-11T15:21:00.000Z', resolvedAt: '2026-12-11T15:21:00.000Z' } });
  f.commit('src/fix.ts');
  await f.sendDone('done.json');
  assert.equal(f.rows('done-refused-tests-step').length, 0);
  assert.equal(f.reviewOpened(), true, JSON.stringify(f.hive.logTail(30)));
});

test('a handoff testsReady done still goes to review (the Boss reviews the tests)', async (t) => {
  const f = await floor(t, { then: 'handoff' });
  await f.sendDone('done.json');
  assert.equal(f.rows('done-refused-tests-step').length, 0, JSON.stringify(f.hive.logTail(30)));
});

test('a coverage card ends its single tests step in a done', async (t) => {
  const f = await floor(t, { kind: 'coverage' });
  await f.sendDone('done.json');
  assert.equal(f.rows('done-refused-tests-step').length, 0, JSON.stringify(f.hive.logTail(30)));
});

test('card 1183: a held tests-step done re-arms the checkpoint once so a signal lost to pool churn is retried', async (t) => {
  const f = await floor(t);
  const fired = [];
  f.hive.testsReadyObserver = (sender, cardId, ready) => fired.push([sender, cardId, ready.head]);
  await f.sendDone('done-tests-step.json');
  assert.equal(f.inOutbox('done-tests-step.json'), true, 'held in the outbox');
  assert.equal(f.rows('done-refused-tests-step').length, 0, JSON.stringify(f.hive.logTail(30)));
  await f.hive.routeSettled();
  assert.deepEqual(fired, [[WORKER, CARD, f.head]], 're-armed once, not on every routing pass');
  await f.settleRestart();
  assert.equal(f.rows('done-refused-tests-step').length, 1, JSON.stringify(f.hive.logTail(30)));
  assert.equal(fired.length, 1, 'a refusal after a restart settle does not re-arm');
});

test('card 1183: a done that is not refused does not re-arm the checkpoint', async (t) => {
  const f = await floor(t, { checkpoint: { state: 'done', askedAt: '2026-12-11T15:21:00.000Z', resolvedAt: '2026-12-11T15:21:00.000Z' } });
  const fired = [];
  f.hive.testsReadyObserver = () => fired.push(1);
  f.commit('src/fix.ts');
  await f.sendDone('done.json');
  assert.equal(fired.length, 0);
});


for (const status of ['done', 'declined', 'failed', 'escalated', 'closed', 'weird']) {
  test('card 1183: refused done on a non-open card does not re-arm (status ' + status + ')', async (t) => {
    const f = await floor(t);
    const fired = [];
    f.hive.testsReadyObserver = () => fired.push(1);
    f.hive.writeTasks([{ id: CARD, status }]);
    await f.sendDone('done-tests-step.json');
    assert.equal(fired.length, 0, JSON.stringify(f.hive.logTail(30)));
  });
}

test('card 1183: observer that throws leaves the hold and the later refusal intact', async (t) => {
  const f = await floor(t);
  f.hive.testsReadyObserver = () => { throw new Error('observer boom'); };
  await f.sendDone('done-tests-step.json');
  assert.equal(f.inOutbox('done-tests-step.json'), true, 'held in the outbox');
  assert.equal(f.reviewOpened(), false);
  await f.settleRestart();
  assert.equal(f.rows('done-refused-tests-step').length, 1, JSON.stringify(f.hive.logTail(30)));
  assert.match(f.workerMail(), /checkpoint restarted you/);
});

test('card 1183: a throwing notifyTestsReady in the gate still sends the refusal receipt and mail', async (t) => {
  const f = await floor(t);
  f.hive.notifyTestsReady = () => { throw new Error('rearm boom'); };
  const receipts = [];
  const orig = f.hive.writeEditReceipt.bind(f.hive);
  f.hive.writeEditReceipt = (...a) => { receipts.push(a); return orig(...a); };
  await f.sendDone('done-tests-step.json');
  assert.equal(f.inOutbox('done-tests-step.json'), true, 'a throwing re-arm still holds the done');
  assert.equal(f.rows('tests-step-rearm-failed').length, 1, JSON.stringify(f.hive.logTail(30)));
  await f.settleRestart();
  assert.equal(f.rows('done-refused-tests-step').length, 1, JSON.stringify(f.hive.logTail(30)));
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0][1], 'edit-1183');
  assert.equal(receipts[0][4].ok, false);
  assert.match(f.workerMail(), /checkpoint restarted you/);
});

test('card 1183: a card reassigned mid tests step holds and re-arms the new assignee done, and refuses nothing for the old one', async (t) => {
  const f = await floor(t);
  const fired = [];
  f.hive.testsReadyObserver = (sender, cardId, ready) => fired.push([sender, cardId, ready.head]);
  f.hive.writeTasks([{ id: CARD, assignee: 'squirtle' }]);
  await f.sendDone('old-done.json');
  assert.equal(f.rows('done-refused-tests-step').length, 0, JSON.stringify(f.hive.logTail(30)));
  assert.equal(fired.length, 0);
  await f.sendDone('new-done.json', 'squirtle');
  assert.equal(f.inOutbox('new-done.json', 'squirtle'), true, 'held in the outbox');
  assert.equal(f.rows('done-refused-tests-step').length, 0, JSON.stringify(f.hive.logTail(30)));
  assert.deepEqual(fired, [['squirtle', CARD, f.head]]);
});

test('card 1183: a checkpoint settled for the old assignee leaves the reassigned card held and re-armed for the new assignee', async (t) => {
  const f = await floor(t, { checkpoint: { state: 'done', askedAt: '2026-12-11T15:21:00.000Z', resolvedAt: '2026-12-11T15:21:00.000Z', assignee: WORKER } });
  const fired = [];
  f.hive.testsReadyObserver = (sender, cardId, ready) => fired.push([sender, cardId, ready.head]);
  f.hive.writeTasks([{ id: CARD, assignee: 'squirtle' }]);
  await f.sendDone('new-done.json', 'squirtle');
  assert.equal(f.inOutbox('new-done.json', 'squirtle'), true, 'held in the outbox');
  assert.equal(f.rows('done-refused-tests-step').length, 0, JSON.stringify(f.hive.logTail(30)));
  assert.deepEqual(fired, [['squirtle', CARD, f.head]]);
});

// Totodile, task-20261224053211-795: a spare `<card>-merged` branch at an older head bounded every implement commit.
test('a spare branch of the same card at an older head does not hide the implement commits', async (t) => {
  const f = await floor(t);
  f.hive.settleTestsCheckpoint(CARD, 'Checkpoint: failing tests committed; implementing in a fresh session.', 'restart', f.head);
  await f.hive.routeSettled();
  f.commit('src/fix.ts');
  git(f.wt, 'branch', BRANCH + '-merged');
  f.commit('test/c.test.cjs');
  await f.sendDone('done.json');
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.rows('done-refused-tests-step').length, 0, tail);
  assert.equal(f.reviewOpened(), true, tail);
});

// A takeover past the tests step drops testsReady.branch (it is in the former worker's namespace); the new worker's
// finished done must still resolve to a head, on whichever branch the work is.
const NEW = 'squirtle';
const OWN = 'squirtle/tests-step-done';
async function takenOver(t) {
  const f = await floor(t);
  assert.ok(f.hive.patchTask(CARD, { assignee: NEW }));
  f.hive.settleTestsCheckpoint(CARD, 'Checkpoint: failing tests committed; implementing in a fresh session.', 'restart');
  const card = () => f.hive.tasks().tasks.find((c) => c.id === CARD);
  assert.equal(card().testsReady.branch, undefined, 'the takeover dropped the branch');
  assert.equal(card().testsReady.formerBranch, BRANCH);
  assert.equal(card().testsCheckpoint.assignee, NEW);
  const repo = path.join(path.dirname(f.wt), 'repo');
  // The gate on its own, for a card whose repo the harness knows (the merge path needs none of it).
  const knownRepo = () => {
    fs.writeFileSync(path.join(path.dirname(f.wt), 'home', 'hive', 'projects.json'), JSON.stringify([{ name: 'TestProj', repo, base: 'main' }]));
    assert.ok(f.hive.patchTask(CARD, { project: 'TestProj' }));
  };
  const gate = () => {
    const outbox = path.join(path.dirname(f.wt), 'home', 'hive', 'agents', NEW, 'outbox');
    fs.mkdirSync(path.join(outbox, '.sent'), { recursive: true });
    fs.writeFileSync(path.join(outbox, 'gate.json'), '{}');
    const msg = { from: NEW, to: 'god', act: 'done', subject: CARD + ' done', body: 'ready.', cardId: CARD };
    return f.hive.refuseDoneAtTestsStep(msg, msg, Date.now(), path.join(outbox, 'gate.json'), path.join(outbox, '.sent', 'gate.json'));
  };
  return { ...f, repo, card, knownRepo, gate };
}

test('takeover: a done with the implementation on the inherited branch routes to review', async (t) => {
  const f = await takenOver(t);
  f.commit('src/fix.ts');
  await f.sendDone('done.json', NEW);
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.rows('done-refused-tests-step').length, 0, tail);
  assert.equal(f.reviewOpened(), true, tail);
});

test('takeover: a done with the implementation on the new worker\'s own branch routes to review', async (t) => {
  const f = await takenOver(t);
  git(f.wt, 'checkout', '-q', '-b', OWN);
  f.commit('src/fix.ts');
  await f.sendDone('done.json', NEW);
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.rows('done-refused-tests-step').length, 0, tail);
  assert.equal(f.reviewOpened(), true, tail);
});

test('takeover: a done with no commit past the tests head is still refused', async (t) => {
  const f = await takenOver(t);
  await f.sendDone('done.json', NEW);
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), false, tail);
  const refused = f.rows('done-refused-tests-step');
  assert.equal(refused.length, 1, tail);
  assert.equal(JSON.parse(refused[0]).reason, 'tests-head', 'refused for what the head holds, not for an unresolved tip');
});

// Send-back 1: main moves while the card changes hands, and the new worker's head is a commit of the target that holds
// none of this card's work. Other cards' merged files are not this card's implement commits.
function moveBase(f) {
  const repo = path.join(path.dirname(f.wt), 'repo');
  put(repo, 'src/other-card.ts', 'export const other = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'another card');
  return repo;
}
async function refusedWithNoWork(f, from = NEW) {
  await f.sendDone('done.json', from);
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), false, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 1, tail);
}

test('takeover: a new branch cut from a moved base with no work is still refused', async (t) => {
  const f = await takenOver(t);
  moveBase(f);
  git(f.wt, 'checkout', '-q', '-b', OWN, 'main');
  await refusedWithNoWork(f);
});

test('takeover: a recorded worktree cut from a moved base with no work is still refused', async (t) => {
  const f = await takenOver(t);
  const repo = moveBase(f);
  const own = path.join(path.dirname(f.wt), 'squirtle-wt');
  git(repo, 'worktree', 'add', '-q', '-b', OWN, own, 'main');
  const card = f.hive.tasks().tasks.find((c) => c.id === CARD);
  assert.ok(f.hive.patchTask(CARD, { testsReady: { ...card.testsReady, worktree: own } }));
  await refusedWithNoWork(f);
});

test('takeover: the configured base holds a no-work head when the main checkout names no branch', async (t) => {
  const f = await takenOver(t);
  const repo = moveBase(f);
  f.knownRepo();
  git(f.wt, 'checkout', '-q', '-b', OWN, 'main');
  git(repo, 'checkout', '-q', '--detach');
  await refusedWithNoWork(f);
});

test('a tests branch reset onto a moved base with no work is still refused', async (t) => {
  const f = await floor(t);
  f.hive.settleTestsCheckpoint(CARD, 'Checkpoint: failing tests committed; implementing in a fresh session.', 'restart', f.head);
  await f.hive.routeSettled();
  moveBase(f);
  git(f.wt, 'reset', '-q', '--hard', 'main');
  await refusedWithNoWork(f, WORKER);
});

test('takeover: work from a moved base that never took the tests commit still routes to review', async (t) => {
  const f = await takenOver(t);
  moveBase(f);
  git(f.wt, 'checkout', '-q', '-b', OWN, 'main');
  f.commit('src/fix.ts');
  await f.sendDone('done.json', NEW);
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.rows('done-refused-tests-step').length, 0, tail);
  assert.equal(f.reviewOpened(), true, tail);
});

test('takeover: work already landed on the base is not held, by sha or as a rebased copy', async (t) => {
  for (const land of ['merge', 'rebase']) {
    const f = await takenOver(t);
    const repo = path.join(path.dirname(f.wt), 'repo');
    f.commit('src/fix.ts');
    if (land === 'rebase') {
      moveBase(f);
      git(f.wt, 'checkout', '-q', '-b', OWN);
      git(f.wt, 'rebase', '-q', 'main');
    }
    git(repo, 'merge', '-q', '--ff-only', land === 'rebase' ? OWN : BRANCH);
    assert.equal(f.gate(), false, land + ': ' + JSON.stringify(f.hive.logTail(30)));
  }
});

test('takeover: a done with only more tests past the tests head is still refused', async (t) => {
  const f = await takenOver(t);
  f.commit('test/more.test.cjs');
  await f.sendDone('done.json', NEW);
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), false, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 1, tail);
});

test('takeover: the inherited branch the harness started the new worker on is judged when the recorded worktree is gone', async (t) => {
  const f = await takenOver(t);
  f.knownRepo();
  assert.ok(f.hive.patchTask(CARD, { workBranch: { branch: BRANCH, worker: NEW } }));
  f.commit('src/fix.ts');
  git(f.repo, 'worktree', 'remove', '--force', f.wt);
  assert.equal(f.gate(), false, JSON.stringify(f.hive.logTail(30)));
});

test('takeover: the new worker\'s own branch in another worktree is judged, reviewed and merged', async (t) => {
  const { typedMergeBranch } = loadTs('src/main/harnessFfMerge.ts');
  const f = await takenOver(t);
  f.knownRepo();
  assert.ok(f.hive.patchTask(CARD, { workBranch: { branch: BRANCH, worker: NEW } }));
  const own = path.join(path.dirname(f.wt), 'squirtle-wt');
  git(f.repo, 'worktree', 'add', '-q', '-b', OWN, own, BRANCH);
  put(own, 'src/fix.ts', 'export const x = 1;\n');
  git(own, 'add', '.');
  git(own, 'commit', '-qm', 'implement');
  const info = f.hive.reviewMergeInfo(f.card(), { from: NEW, subject: CARD + ' done', body: 'ready.' });
  assert.equal(info.branch, OWN, 'the review opens at the new worker\'s branch');
  assert.equal(info.head, git(own, 'rev-parse', 'HEAD'));
  const roster = [{ id: WORKER, name: 'Bulbasaur' }, { id: NEW, name: 'Squirtle' }];
  assert.equal(typedMergeBranch(f.repo, f.card(), NEW, roster), OWN, 'the merge uses the new worker\'s branch');
  assert.equal(f.gate(), false, JSON.stringify(f.hive.logTail(30)));
});

test('card 1183: done on a card truly on its tests step is refused as before with no restart', async (t) => {
  const f = await floor(t, { then: 'handoff' });
  const fired = [];
  f.hive.testsReadyObserver = () => fired.push(1);
  await f.sendDone('done.json');
  assert.equal(f.rows('done-refused-tests-step').length, 0);
  assert.equal(fired.length, 0);
});
