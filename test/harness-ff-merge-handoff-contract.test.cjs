'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

const commit = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

function makeRepos(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-contract-'));
  t.after(() => rmTree(tmp));
  const mainRepo = path.join(tmp, 'main-repo');
  const wt = path.join(tmp, 'worktree');
  git('init', '-q', '-b', 'master', mainRepo);
  commit(mainRepo, 'base.txt', 'base');
  git('-C', mainRepo, 'worktree', 'add', '-q', '-b', 'worker/feature-1', wt, 'master');
  commit(wt, 'tests/red.txt', 'failing tests');
  return { mainRepo, wt, deps: { repos: { GT: mainRepo, HoHo: mainRepo } } };
}

const GREEN = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';
// Real shape of Grookey's 647b1063 report: labelled red-first baseline, then the final green run.
const RED_FIRST_THEN_GREEN = `Red-first baseline (before fix): Failed!  - Failed:     4, Passed:     1, Skipped:     0, Total:     5\nFinal: ${GREEN}`;

const card = (over) => ({ id: 'wwr-task-1', title: 'T', assignee: 'w1', status: 'blocked', project: 'WWR', brief: 'b', steps: [{ title: 'work', kind: 'code' }], ...over });
// A worker's card that declares the branch its prose names (a merge handoff, not a critique).
const wcard = (over) => card({ branch: 'worker/feature-1', ...over });
const done = (body, subject = 'wwr-task-1 done') => ({ act: 'done', to: 'boss', subject, body });
const head = (repo) => git('-C', repo, 'rev-parse', 'HEAD');
/** Card 3987: green Camp suite evidence for the exact (target tip, worker head) pair; a WWR merge lands only on it. */
const gtGreen = (repo, wt) => ({ repo, base: git('-C', repo, 'rev-parse', 'master'), candidate: head(wt), result: { ok: true, line: 'wwr gate green' } });

// ─── (a) a report with no real branch is not a merge handoff ────────────────

test('a read-only critique whose prose says "branch" is not a merge handoff', (t) => {
  const { mainRepo, deps } = makeRepos(t);
  const msg = done(
    'wwr-task-1 done: design critique only, no code. The branch of the design that worries me is the shop loop; ' +
      'it relies on gear/3c balance. Verdict: rework the ladder. No tests (read-only review).'
  );
  assert.equal(handleHarnessFfMerge('w1', msg, [card()], deps), null);
  assert.equal(head(mainRepo), git('-C', mainRepo, 'rev-parse', 'master'));
});

// ─── (b) a tests-first handoff is never auto-merged ─────────────────────────

test('a tests-first handoff at its testsReady head is skipped, not merged, and claims no pass', (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  const before = head(mainRepo);
  const testsHead = head(wt);
  const c = card({ testsReady: { branch: 'worker/feature-1', worktree: wt, head: testsHead, then: 'handoff' } });
  const out = handleHarnessFfMerge('w1', done(`Branch worker/feature-1 tests ready\nFailed!  - Failed:     4, Passed:     1`), [c], deps);
  assert.ok(out, 'outcome expected');
  assert.equal(out.ok, false);
  assert.equal(out.skipped, true);
  assert.match(out.reason, /tests-first/i);
  assert.equal(out.testLine, undefined);
  assert.equal(head(mainRepo), before, 'red tests must not land on master');
});

test('a tests-first handoff with a green-looking report is still not merged before Boss review', (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  const before = head(mainRepo);
  const c = card({ testsReady: { branch: 'worker/feature-1', worktree: wt, head: head(wt).slice(0, 8), then: 'handoff' } });
  const out = handleHarnessFfMerge('w1', done(`Branch worker/feature-1\n${RED_FIRST_THEN_GREEN}`), [c], deps);
  assert.equal(out.skipped, true);
  assert.equal(head(mainRepo), before);
});

test('implementation commits on top of a tests-first head still merge when the final result is green', (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  const testsHead = head(wt);
  commit(wt, 'src/fix.txt', 'implementation');
  const c = card({ testsReady: { branch: 'worker/feature-1', worktree: wt, head: testsHead, then: 'implement' } });
  const out = handleHarnessFfMerge('w1', done(`Branch worker/feature-1\n${RED_FIRST_THEN_GREEN}`), [c], deps, undefined, false, gtGreen(mainRepo, wt));
  assert.equal(out.ok, true);
  assert.equal(head(mainRepo), head(wt));
});

// ─── (c) already-integrated branches and closed cards are idempotent ────────

test('a branch already integrated into master is skipped without claiming its tests passed', (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  git('-C', mainRepo, 'merge', '-q', '--ff-only', 'worker/feature-1');
  const before = head(mainRepo);
  // Only a red baseline is quoted: integration is reported, not a pass.
  const out = handleHarnessFfMerge('w1', done(`Branch worker/feature-1 (worktree ${wt})\nFailed!  - Failed:     4, Passed:     1`), [wcard()], deps);
  assert.equal(out.ok, false);
  assert.equal(out.skipped, true);
  assert.match(out.reason, /already integrated/i);
  assert.equal(out.testLine, undefined);
  assert.equal(head(mainRepo), before);
});

test('a done report for a card the Boss already closed is skipped, even when the branch is not integrated', (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  const before = head(mainRepo);
  const out = handleHarnessFfMerge('w1', done(`Branch worker/feature-1 (worktree ${wt})\n${GREEN}`), [wcard({ status: 'done' })], deps);
  assert.equal(out.ok, false);
  assert.equal(out.skipped, true);
  assert.match(out.reason, /closed|done/i);
  assert.equal(head(mainRepo), before);
});

test('a genuine final failure on an open, unintegrated branch is still declined (gate 3)', (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  // Card 3987: HoHo (target main) keeps worker-test-line gating; a GT done now queues Camp's suite instead.
  git('-C', mainRepo, 'branch', '-m', 'master', 'main');
  const before = head(mainRepo);
  const out = handleHarnessFfMerge('w1', done(`Branch worker/feature-1 (worktree ${wt})\n${GREEN}\nFinal: Failed!  - Failed:     2, Passed:     29`), [wcard({ project: 'HoHo' })], deps);
  assert.equal(out.ok, false);
  assert.notEqual(out.skipped, true);
  assert.equal(out.gate, 3);
  assert.equal(head(mainRepo), before);
});

// ─── through the outbox: no retry mail for skips or duplicates ──────────────

async function hiveWith(t, deps, tasks, bossId = 'god') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-contract-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: bossId, name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  // Card 3987: a WWR merge waits on Camp's suite; stub it green and settle the queue inside routeSettled.
  hive.gtSuiteRunner = async () => ({ ok: true, line: 'wwr gate green' });
  const settle = hive.routeSettled.bind(hive);
  hive.routeSettled = async () => { const n = await settle(); await hive.campSuiteQueue; await settle(); await hive.flushWrites(); return n; };
  hive.setFfMergeDeps(deps);
  hive.writeTasks(tasks);
  const post = (name, msg, sender = 'w1') => fs.writeFileSync(path.join(home, 'hive', 'agents', sender, 'outbox', name), JSON.stringify(msg));
  return { hive, post };
}

test('through outbox: a duplicate done delivery merges once and sends no retry mail', async (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  const { hive, post } = await hiveWith(t, deps, [wcard({ status: 'doing' })]);
  const msg = done(`Branch worker/feature-1 (worktree ${wt})\n${RED_FIRST_THEN_GREEN}`);
  post('done1.json', msg);
  await hive.routeSettled();
  assert.equal(head(mainRepo), head(wt));
  post('done2.json', msg);
  await hive.routeSettled();
  const logs = hive.logTail(100);
  assert.equal(logs.filter((e) => e.kind === 'auto-merge').length, 1);
  assert.ok(!logs.some((e) => e.kind === 'auto-merge-decline'), 'duplicate must not be a decline');
  assert.ok(logs.some((e) => e.kind === 'auto-merge-skip'), 'duplicate is logged as a skip');
  // The fixture card has no coverage or tokens, so its one mail is the merge-time paperwork notice, sent once.
  assert.deepEqual(hive.inbox('w1').map((m) => m.subject), ['wwr-task-1 is merged but not closed'], 'no rebuild/retry mail');
});

test('through outbox: a done report on a closed card sends no retry mail', async (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  commit(mainRepo, 'moved.txt', 'master moved on');
  const { hive, post } = await hiveWith(t, deps, [wcard({ status: 'done' })]);
  post('late.json', done(`Branch worker/feature-1 (worktree ${wt})\nFailed!  - Failed:     4, Passed:     1`));
  await hive.routeSettled();
  const logs = hive.logTail(100);
  assert.ok(!logs.some((e) => e.kind === 'auto-merge-decline'));
  assert.equal(hive.inbox('w1').length, 0);
});

test('through outbox: a read-only critique report sends no retry mail', async (t) => {
  const { deps } = makeRepos(t);
  const { hive, post } = await hiveWith(t, deps, [card({ status: 'doing', id: 'wwr-gear-3c-critic' })]);
  post('critique.json', done('wwr-gear-3c-critic done. Read-only critique on branch of the economy design: rework ladder. No code, no tests.', 'wwr-gear-3c-critic done'));
  await hive.routeSettled();
  const logs = hive.logTail(100);
  assert.ok(!logs.some((e) => e.kind === 'auto-merge-decline'));
  assert.equal(hive.inbox('w1').length, 0);
});

test('through outbox: a required or open Lime approval holds a green handoff', async (t) => {
  for (const fields of [
    { humanQA: [{ q: 'Ready to merge?' }] },
    { approvalRequired: true },
    { steps: [{ title: 'Capture for review', kind: 'visual-judgment' }] }
  ]) {
    const { mainRepo, wt, deps } = makeRepos(t);
    const before = head(mainRepo);
    const { hive, post } = await hiveWith(t, deps, [wcard({ status: 'doing', ...fields })]);
    post('done.json', done(`Branch worker/feature-1 (worktree ${wt})\n${GREEN}`));
    await hive.routeSettled();
    assert.equal(head(mainRepo), before);
    assert.notEqual(hive.tasks().tasks[0].status, 'done');
    assert.ok(hive.logTail(100).some((e) => e.kind === 'auto-merge-decline' && e.reason === 'approval pending'));
    assert.equal(hive.inbox('w1').length, 0);
    const boss = hive.inbox('god');
    assert.equal(boss.length, 1, 'one mail holds both the done and the reason it is held');
    assert.match(boss[0].body, /ask_lime.*on_approve/);
    assert.ok(boss[0].body.includes(GREEN), 'the done body rides in it');
    assert.match(`${boss[0].subject}\n${boss[0].body}`, /wwr-task-1 done/, 'the done subject rides in it');
    assert.ok(boss[0].from === 'w1' || /Done from w1:/.test(boss[0].body), 'the done sender rides in it');
    assert.match(boss[0].body, /approval/i);
  }
});

test('a recorded Lime approval covers the held branch head and lifts the approval hold (card 2157)', async (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  const limeApproval = { head: head(wt), patchIds: [], answeredAt: '2026-12-07T00:24:08Z' };
  const { hive, post } = await hiveWith(t, deps, [wcard({ status: 'doing', approvalRequired: true, approvalHeldAt: '2026-12-07T00:00:00Z', limeApproval })]);
  post('done.json', done(`Branch worker/feature-1 (worktree ${wt})\n${GREEN}`));
  await hive.routeSettled();
  assert.ok(!hive.logTail(100).some((e) => e.kind === 'auto-merge-decline' && e.reason === 'approval pending'));
  assert.equal(head(mainRepo), head(wt));
});

test('a recorded Lime approval of another head does not lift the hold once the token net moved to higher (card 3961)', async (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  const before = head(mainRepo);
  const limeApproval = { head: '0123456789abcdef0123456789abcdef01234567', patchIds: [], answeredAt: '2026-12-07T00:24:08Z' };
  const { hive, post } = await hiveWith(t, deps, [wcard({ status: 'doing', approvalRequired: true, limeApproval, tokens: { net: 'higher', adds: 'x', removes: 'x', payer: 'boss', reason: 'x' } })]);
  post('done.json', done(`Branch worker/feature-1 (worktree ${wt})\n${GREEN}`));
  await hive.routeSettled();
  assert.equal(head(mainRepo), before);
  assert.ok(hive.logTail(100).some((e) => e.kind === 'auto-merge-decline' && e.reason === 'approval pending'));
});

test('through outbox: an ask queued behind a worker done still holds the branch', async (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  const before = head(mainRepo);
  const bossId = 'z-boss';
  const { hive, post } = await hiveWith(t, deps, [wcard({ status: 'doing' })], bossId);
  post('done.json', done(`Branch worker/feature-1 (worktree ${wt})\n${GREEN}`));
  post('ask.json', {
    to: 'harness', act: 'task-patch',
    body: { id: 'wwr-task-1', humanQAAppend: { q: 'Ready to merge?', answers: 'yes_no' } }
  }, bossId);
  await hive.routeSettled();
  assert.equal(head(mainRepo), before);
  assert.ok(hive.logTail(100).some((e) => e.kind === 'auto-merge-decline' && e.reason === 'approval pending'));
});

test('closing a card through patch_card cannot bypass an approval hold', async (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  const before = head(mainRepo);
  const { hive, post } = await hiveWith(t, deps, [card({ approvalRequired: true })]);
  post('close.json', {
    to: 'harness', act: 'task-patch',
    body: { id: 'wwr-task-1', status: 'done', brief: `Branch worker/feature-1 (worktree ${wt})\n${GREEN}` }
  }, 'god');
  await hive.routeSettled();
  assert.equal(head(mainRepo), before);
  assert.notEqual(hive.tasks().tasks[0].status, 'done');
  assert.match(hive.inbox('god')[0].subject, /approval pending/);
});

// ─── late worker status patches cannot reopen a Boss-closed card ────────────

test('a worker cannot move a Boss-closed card back to blocked or doing', () => {
  const tasks = [card({ status: 'done' })];
  for (const status of ['blocked', 'doing', 'todo']) {
    const plan = planTaskMessage({ act: 'task-patch', body: { id: 'wwr-task-1', status, notesAppend: 'awaiting boss merge' }, sender: 'w1', isBoss: false, tasks, now: 'n' });
    assert.equal(plan.ok, false, `worker ${status} on a done card must be refused`);
    assert.match(plan.reason, /closed|done/i);
  }
  const note = planTaskMessage({ act: 'task-patch', body: { id: 'wwr-task-1', notesAppend: 'fyi' }, sender: 'w1', isBoss: false, tasks, now: 'n' });
  assert.equal(note.ok, true, 'a note on a closed card is still allowed');
  const boss = planTaskMessage({ act: 'task-patch', body: { id: 'wwr-task-1', status: 'todo' }, sender: 'god', isBoss: true, tasks, now: 'n' });
  assert.equal(boss.ok, true, 'the Boss can still reopen');
});

// ─── (d) a pending review holds the auto-merge ──────────────────────────────

// The card as the real patch path leaves it after one note; only a worker's note types a pending gate.
const noted = (sender, note) => {
  const before = card({ kind: 'code' });
  const plan = planTaskMessage({ act: 'task-patch', body: { id: before.id, notesAppend: note }, sender, isBoss: sender !== 'w1', tasks: [before], now: 'n' });
  assert.equal(plan.ok, true, plan.reason);
  const { id, status, branch, ...typed } = { ...before, ...plan.patch };
  return typed;
};

test('review gates: open humanQA, art kind and a declared gate hold the merge; a plain code card still merges', (t) => {
  const cases = [
    ['unanswered humanQA', { humanQA: [{ q: 'wording?' }] }, 'Branch worker/feature-1\n' + GREEN, /approval pending/],
    ['answered humanQA merges', { humanQA: [{ q: 'x', a: 'ok' }] }, 'Branch worker/feature-1\n' + GREEN, null],
    ['art kind splat', { kind: 'splat' }, 'Branch worker/feature-1\n' + GREEN, /art kind/],
    ['art kind visual-judgment', { kind: 'visual-judgment' }, 'Branch worker/feature-1\n' + GREEN, /approval pending/],
    ['declared Snivy gate', {}, 'Branch worker/feature-1\n' + GREEN + '\nSnivy taste gate requested; Lime review ask after that', /pending review gate/],
    ['worker note awaiting Lime', noted('w1', 'awaiting Lime wording'), 'Branch worker/feature-1\n' + GREEN, /pending review gate/],
    ['worker note opening with Harness holds', noted('w1', 'Harness change ready; Snivy gate requested'), 'Branch worker/feature-1\n' + GREEN, /pending review gate/],
    ['harness rework note quoting review pending still merges', noted('harness', 'rework from harness: merge review findings:\nhiveAutoMerge.ts:616 only mails the Boss "review pending"'), 'Branch worker/feature-1\n' + GREEN, null],
    ['boss note quoting review pending still merges', noted('god', 'the old gate said review pending'), 'Branch worker/feature-1\n' + GREEN, null],
    ['a send-back ends the worker gate', { ...noted('w1', 'Snivy gate requested'), sendBacks: 1 }, 'Branch worker/feature-1\n' + GREEN, null],
    ['a design send-back ends the worker gate', { ...noted('w1', 'Snivy gate requested'), designReview: { round: 1 } }, 'Branch worker/feature-1\n' + GREEN, null],
  ];
  for (const [name, over, body, held] of cases) {
    const { mainRepo, wt, deps } = makeRepos(t);
    const before = head(mainRepo);
    const out = handleHarnessFfMerge('w1', done(body), [wcard(over)], deps, undefined, false, gtGreen(mainRepo, wt));
    if (held) {
      assert.equal(out.skipped, true, name);
      assert.equal(out.reviewGate, true, name);
      assert.match(out.reason, held, name);
      assert.equal(head(mainRepo), before, name);
    } else {
      assert.equal(out.ok, true, name);
      assert.equal(head(mainRepo), head(wt), name);
    }
  }
});

test('review gates do not hold a Boss close', (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  const out = handleHarnessFfMerge('w1', done('Branch worker/feature-1\n' + GREEN), [wcard({ kind: 'splat' })], deps, undefined, true, gtGreen(mainRepo, wt));
  assert.equal(out.ok, true);
  assert.equal(head(mainRepo), head(wt));
});

// ─── card 2190: rebased patch-id path and Boss re-hold ───────────────────────

const { limeApprovalFor } = loadTs('src/main/approvedMerge.ts');

// Lime approved the branch head, then master moved and the branch was rebased: a new head with the same patch ids.
function approvedThenRebased(t) {
  const r = makeRepos(t);
  const approved = limeApprovalFor({ repo: r.mainRepo, target: 'master', head: head(r.wt) }, '2026-12-07T00:24:08Z');
  commit(r.mainRepo, 'moved.txt', 'master moved');
  git('-C', r.wt, 'rebase', '-q', 'master');
  assert.notEqual(head(r.wt), approved.head, 'the rebase gave the branch a new head');
  assert.ok(approved.patchIds.length > 0);
  return { ...r, approved };
}

test('harness gate: a rebased head with the approved patch ids passes the approval hold', async (t) => {
  const { mainRepo, wt, deps, approved } = approvedThenRebased(t);
  const { hive, post } = await hiveWith(t, deps, [wcard({ status: 'doing', approvalRequired: true, approvalHeldAt: '2026-12-07T00:00:00Z', limeApproval: approved })]);
  post('done.json', done(`Branch worker/feature-1 (worktree ${wt})\n${GREEN}`));
  await hive.routeSettled();
  assert.ok(!hive.logTail(100).some((e) => e.kind === 'auto-merge-decline' && e.reason === 'approval pending'));
  assert.equal(head(mainRepo), head(wt));
});

test('harness gate: a head with different patch ids stays held', async (t) => {
  const { mainRepo, wt, deps, approved } = approvedThenRebased(t);
  commit(wt, 'extra.txt', 'a commit Lime never saw');
  const before = head(mainRepo);
  const { hive, post } = await hiveWith(t, deps, [wcard({ status: 'doing', approvalRequired: true, limeApproval: approved })]);
  post('done.json', done(`Branch worker/feature-1 (worktree ${wt})\n${GREEN}`));
  await hive.routeSettled();
  assert.equal(head(mainRepo), before);
  assert.ok(hive.logTail(100).some((e) => e.kind === 'auto-merge-decline' && e.reason === 'approval pending'));
});

test('harness gate: a hold set after Lime answered beats limeApproval, one set before does not', async (t) => {
  for (const [heldAt, lifted] of [['2026-12-08T00:00:00Z', false], ['2026-12-06T00:00:00Z', true]]) {
    const { mainRepo, wt, deps } = makeRepos(t);
    const before = head(mainRepo);
    const limeApproval = { head: head(wt), patchIds: [], answeredAt: '2026-12-07T00:24:08Z' };
    const { hive, post } = await hiveWith(t, deps, [wcard({ status: 'doing', approvalRequired: true, approvalHeldAt: heldAt, limeApproval })]);
    post('done.json', done(`Branch worker/feature-1 (worktree ${wt})\n${GREEN}`));
    await hive.routeSettled();
    const declined = hive.logTail(100).some((e) => e.kind === 'auto-merge-decline' && e.reason === 'approval pending');
    assert.equal(declined, !lifted, `hold set ${heldAt}`);
    assert.equal(head(mainRepo) === before, !lifted);
  }
});

test('patchTask stamps approvalHeldAt whenever a patch sets approvalRequired true, even on an already-held card', async (t) => {
  const { deps } = makeRepos(t);
  const { hive } = await hiveWith(t, deps, [wcard({ status: 'doing', approvalRequired: true })]);
  hive.patchTask('wwr-task-1', { approvalRequired: true });
  const stamp = hive.tasks().tasks[0].approvalHeldAt;
  assert.ok(Date.parse(stamp) > 0, 'stamped');
  hive.patchTask('wwr-task-1', { notes: 'unrelated' });
  assert.equal(hive.tasks().tasks[0].approvalHeldAt, stamp, 'an unrelated patch keeps the stamp');
});

// ─── refs/heads route: the approval must match the branch being merged ─────
// A later head is otherwise carried (card 3961); test 1 sets tokens net higher so only the exact-head match could lift the hold.

test('harness gate: a tag named like the branch at the approved head does not lift the hold on a moved branch', async (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  const approved = limeApprovalFor({ repo: mainRepo, target: 'master', head: head(wt) }, '2026-12-07T00:24:08Z');
  git('-C', mainRepo, 'tag', 'worker/feature-1', approved.head);
  commit(wt, 'after-approval.txt', 'work Lime never saw');
  const before = head(mainRepo);
  assert.equal(git('-C', mainRepo, 'rev-parse', 'worker/feature-1'), approved.head, 'the bare name resolves to the tag');
  assert.notEqual(git('-C', mainRepo, 'rev-parse', 'refs/heads/worker/feature-1'), approved.head);
  const { hive, post } = await hiveWith(t, deps, [wcard({ status: 'doing', approvalRequired: true, approvalHeldAt: '2026-12-07T00:00:00Z', limeApproval: approved, tokens: { net: 'higher' } })]);
  post('done.json', done(`Branch worker/feature-1 (worktree ${wt})\n${GREEN}`));
  await hive.routeSettled();
  assert.ok(hive.logTail(100).some((e) => e.kind === 'auto-merge-decline' && e.reason === 'approval pending'));
  assert.equal(head(mainRepo), before);
});

test('harness gate: an approval of another branch head does not lift the hold on the merged branch', async (t) => {
  const { mainRepo, wt, deps } = makeRepos(t);
  const other = path.join(path.dirname(wt), 'other');
  git('-C', mainRepo, 'worktree', 'add', '-q', '-b', 'worker/feature-2', other, 'master');
  commit(other, 'tests/other.txt', 'other work');
  const approved = limeApprovalFor({ repo: mainRepo, target: 'master', head: head(other), branch: 'worker/feature-2' }, '2026-12-07T00:24:08Z');
  const before = head(mainRepo);
  const { hive, post } = await hiveWith(t, deps, [wcard({ status: 'doing', approvalRequired: true, approvalHeldAt: '2026-12-07T00:00:00Z', limeApproval: approved })]);
  post('done.json', done(`Branch worker/feature-1 (worktree ${wt})\n${GREEN}`));
  await hive.routeSettled();
  assert.ok(hive.logTail(100).some((e) => e.kind === 'auto-merge-decline' && e.reason === 'approval pending'));
  assert.equal(head(mainRepo), before);
});
