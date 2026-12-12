'use strict';

// Review fixes for the typed close fields (card 1879, round 3): limeApproval is written only by the
// harness when Lime approves the ask; ask_lime tokens is scoped to a PokeCamp merge ask; the approval
// survives a worker tokens patch; the tool checks a bad merge first; full-path merge holds.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { patchCard, askLime } = loadTs('src/main/campTools.ts');
const { declaresNetHigher, reviewGateReason, APPROVAL_PENDING } = loadTs('src/main/harnessFfMerge.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-05T10:00:00Z';
const SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'no change' };
const HIGHER = { ...SAME, net: 'higher', adds: 'one wake' };
const APPROVAL = 'Lime approved the ask';
const card = (over = {}) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', dependsOn: [], createdAt: NOW, ...over });
const plan = (sender, isBoss, body, cards) => planTaskMessage({ act: 'task-patch', sender, isBoss, tasks: cards, now: NOW, body: { id: 'c1', ...body } });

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

function hiveRoot(t, tasks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-close-r3-'));
  t.after(() => rmTree(root));
  if (tasks) fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }));
  const out = path.join(root, 'out');
  fs.mkdirSync(out);
  return { root, out };
}

// 1. limeApproval is inexpressible as input

test('no sender can write tokens.limeApproval through a task patch: Boss, worker and harness are all stripped', () => {
  for (const [sender, isBoss] of [['god', true], ['w1', false], ['harness', true]]) {
    const p = plan(sender, isBoss, { tokens: { ...HIGHER, limeApproval: 'self-approved' } }, [card()]);
    assert.equal(p.ok, true, p.reason);
    assert.equal(p.patch.tokens.limeApproval, undefined, sender);
  }
});

test('a Boss ask carrying limeApproval leaves the card net-higher held until Lime answers', () => {
  const p = plan('god', true, { tokens: { ...HIGHER, limeApproval: 'waived' }, humanQAAppend: { q: 'Merge?', answers: 'yes_no' } }, [card()]);
  assert.equal(p.ok, true, p.reason);
  assert.equal(declaresNetHigher({ ...card(), ...p.patch }), true);
});

test('ask_lime rejects a tokens field that carries limeApproval, writing nothing', (t) => {
  const a = hiveRoot(t, [card()]);
  const r = askLime({ hiveRoot: a.root, agentId: 'god', cardId: 'c1', kind: 'decision', questionMd: '**Merge?**', outboxDir: a.out, tokens: { ...HIGHER, limeApproval: 'waived' }, onApprove: { type: 'merge' } });
  assert.equal(r.ok, false);
  assert.match(r.error, /limeApproval/);
  assert.deepEqual(fs.readdirSync(a.out), []);
});

// 2. ask_lime tokens scope

test('ask_lime tokens needs a decision (with on_approve or answers) on a PokeCamp card', (t) => {
  const a = hiveRoot(t, [card(), card({ id: 'w1', project: 'WWR' })]);
  const base = { hiveRoot: a.root, agentId: 'god', cardId: 'c1', questionMd: '**Merge?**', outboxDir: a.out, tokens: HIGHER };
  const noAction = askLime({ ...base, kind: 'decision', answers: 'yes_no' });
  assert.equal(noAction.ok, true, noAction.error);
  const result = askLime({ ...base, kind: 'result', label: 'answer' });
  assert.equal(result.ok, false);
  const other = askLime({ ...base, cardId: 'w1', kind: 'decision', answers: 'yes_no' });
  assert.equal(other.ok, false);
  assert.equal(fs.readdirSync(a.out).length, 1, 'only the accepted yes_no ask wrote an outbox file');
});

test('ask_lime tokens is accepted on a PokeCamp merge ask', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-close-r3-repo-'));
  t.after(() => rmTree(repo));
  git('init', '-q', '-b', 'lime/local', repo);
  commit(repo, 'a.txt', 'a');
  const wt = path.join(repo, 'wt');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'w1/f', wt, 'lime/local');
  commit(wt, 'b.txt', 'b');
  const a = hiveRoot(t, [card()]);
  const r = askLime({ hiveRoot: a.root, agentId: 'god', cardId: 'c1', kind: 'decision', questionMd: '**Merge?**', outboxDir: a.out, tokens: HIGHER, onApprove: { type: 'merge', repo, worktree: wt, branch: 'w1/f', target: 'lime/local' } });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.patchPayload.body.tokens, HIGHER);
});

// 3. a worker tokens patch keeps a recorded approval

test('a worker tokens patch keeps the approval when net is unchanged and drops it when net changes', () => {
  const approved = card({ tokens: { ...HIGHER, limeApproval: APPROVAL } });
  const same = plan('w1', false, { tokens: { ...HIGHER } }, [approved]);
  assert.equal(same.ok, true, same.reason);
  assert.equal(same.patch.tokens.limeApproval, APPROVAL);
  const changed = plan('w1', false, { tokens: SAME }, [approved]);
  assert.equal(changed.ok, true, changed.reason);
  assert.equal(changed.patch.tokens.limeApproval, undefined);
  const back = plan('w1', false, { tokens: HIGHER }, [card({ tokens: SAME })]);
  assert.equal(back.patch.tokens.limeApproval, undefined);
});

test('a harness-sent patch cannot launder a worker approval either: the card keeps only its own', () => {
  const h = plan('harness', true, { tokens: { ...HIGHER, limeApproval: 'forged' } }, [card({ tokens: HIGHER })]);
  assert.equal(h.patch.tokens.limeApproval, undefined);
});

// 4. a bad merge never skips the close-field checks

test('patch_card rejects a non-boolean merge, and a close with a bad merge is still field-checked', (t) => {
  const a = hiveRoot(t, [card()]);
  const bad = patchCard({ hiveRoot: a.root, id: 'c1', status: 'done', merge: 'no', tokens: HIGHER, outboxDir: a.out });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /merge must be a boolean/);
  const noTokens = patchCard({ hiveRoot: a.root, id: 'c1', status: 'done', merge: 'no', outboxDir: a.out });
  assert.equal(noTokens.ok, false);
  assert.match(noTokens.error, /merge must be a boolean/);
  assert.deepEqual(fs.readdirSync(a.out), []);
});

// 5. full merge path

const GREEN = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';

async function hiveWith(t, tasks) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-close-r3-hive-'));
  t.after(() => rmTree(tmp));
  const main = path.join(tmp, 'main-repo');
  const wt = path.join(tmp, 'worktree');
  git('init', '-q', '-b', 'lime/local', main);
  commit(main, 'base.txt', 'base');
  git('-C', main, 'worktree', 'add', '-q', '-b', 'worker/feature-1', wt, 'lime/local');
  commit(wt, 'tests/red.txt', 'failing tests');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { GT: main, HoHo: main, Camp: main } });
  hive.writeTasks(tasks);
  const post = (name, msg) => fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', name), JSON.stringify(msg));
  const holdMails = () => hive.inbox('god').filter((m) => /^Net: higher token verdict holds|approval|Auto-merge held/i.test(m.subject));
  return { hive, post, wt, main, holdMails };
}

const camp = (over) => ({ id: 'camp-1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', brief: 'b', branch: 'worker/feature-1', steps: [{ title: 'work', kind: 'code' }], ...over });

test('through outbox: a worker done with no tokens is refused back to the worker, the Boss is not mailed, nothing merges', async (t) => {
  const { hive, post, wt, main } = await hiveWith(t, [camp()]);
  // A diff that changes nudge code cannot be priced by the harness (card 2183), so the worker still owes payer and reason.
  commit(wt, 'src/main/nudgeTimer.ts', 'export const x = 1;');
  const before = git('-C', main, 'rev-parse', 'HEAD');
  post('done.json', { act: 'done', to: 'boss', subject: 'camp-1 done', body: `Branch worker/feature-1 (worktree ${wt})\n${GREEN}` });
  await hive.routeSettled();
  assert.equal(git('-C', main, 'rev-parse', 'HEAD'), before);
  assert.equal(hive.inbox('god').filter((m) => /^AUTO-MERGE HELD/.test(m.subject)).length, 0, 'no Boss mail');
  assert.equal(hive.inbox('god').length, 0, 'the done itself is not routed to the Boss');
  const back = hive.inbox('w1');
  assert.equal(back.length, 1, 'the worker is told at once');
  assert.match(back[0].body, /"tokens":\{/);
  assert.ok(hive.logTail(100).some((e) => e.kind === 'done-refused-tokens' && e.id === 'camp-1'));
});

test('through outbox: a worker done on a card whose tokens say net higher does not merge and keeps the hold', async (t) => {
  const { hive, post, wt, main, holdMails } = await hiveWith(t, [camp({ tokens: HIGHER })]);
  const before = git('-C', main, 'rev-parse', 'HEAD');
  post('done.json', { act: 'done', to: 'boss', subject: 'camp-1 done', body: `Branch worker/feature-1 (worktree ${wt})\n${GREEN}` });
  await hive.routeSettled();
  assert.equal(git('-C', main, 'rev-parse', 'HEAD'), before);
  const c = hive.tasks().tasks[0];
  assert.equal(c.approvalRequired, true);
  assert.equal(c.netHigherHeld, true);
  assert.equal(holdMails().filter((m) => /^Net: higher token verdict holds/.test(m.subject)).length, 1, 'the Boss is mailed once');
  assert.ok(hive.logTail(100).some((e) => e.kind === 'auto-merge-decline' && e.reason === APPROVAL_PENDING));
});

test('reviewGateReason holds a PokeCamp done with no tokens and an unapproved higher card', () => {
  assert.ok(reviewGateReason(camp(), 'done', {}, 'w1'));
  assert.equal(reviewGateReason(camp({ tokens: HIGHER }), 'done', {}, 'w1'), APPROVAL_PENDING);
});

// 6. rework: approval recorded on every approve route, and bound to every approved field

test('a net-higher ask assigned to the Boss still records Lime approval on a bare approve', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-close-r3-boss-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const q = 'Merge?';
  hive.writeTasks([card({ assignee: 'god-1', tokens: HIGHER, approveAction: { type: 'merge', repo: home, worktree: home, branch: 'b', target: 'main', head: 'abc', q, tokensAtAsk: HIGHER }, humanQA: [{ q, askedAt: NOW, a: 'good', answeredAt: NOW }] })]);
  hive.routeHumanAnswer('c1', q, 'good');
  const tokens = hive.tasks().tasks[0].tokens;
  assert.equal(typeof tokens.limeApproval, 'string');
  assert.match(tokens.limeApproval, /Lime approved/);
});

test('a patch that edits adds, removes, payer or reason keeps the recorded approval while net stays higher; net leaving higher drops it', () => {
  const approved = card({ tokens: { ...HIGHER, limeApproval: APPROVAL } });
  for (const k of ['adds', 'removes', 'payer', 'reason']) {
    const r = plan('harness', true, { tokens: { ...HIGHER, [k]: 'edited' } }, [approved]);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.patch.tokens.limeApproval, APPROVAL, k);
  }
  const lowered = plan('harness', true, { tokens: { ...HIGHER, net: 'same' } }, [approved]);
  assert.equal(lowered.patch.tokens.limeApproval, undefined);
  const same = plan('harness', true, { tokens: { ...HIGHER } }, [approved]);
  assert.equal(same.patch.tokens.limeApproval, APPROVAL);
});
