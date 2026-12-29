'use strict';

// What a done with a ~/.claude change does before Lime is asked: finish_card builds it from the copy, the done is
// checked, and every change is reviewed, whatever the card's lane.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { configFloor, git, put, read, ID, AGENT, RULE, HOOK, HOOK_TEST, OPEN } = require('../test-support/claude-config-floor.cjs');

const OTHER_RULE = 'rules/other.md';

// ── finish_card ──

test('claude-config finish_card: the default change holds committed and uncommitted files', async (t) => {
  const c = await configFloor(t);
  const { cwd } = await c.start();
  const files = { [RULE]: 'committed\n', [HOOK]: 'staged\n', [OTHER_RULE]: 'unstaged\n', 'rules/new.md': 'untracked\n' };
  c.edit({ [RULE]: files[RULE] }, cwd);
  git(cwd, 'commit', '-qam', 'part one');
  c.edit(files, cwd);
  git(cwd, 'add', HOOK);
  c.edit({ 'ignored/log.txt': 'noise\n' }, cwd);
  const res = await c.finish(cwd);
  assert.ok(!res.isError, res.text);
  assert.deepEqual(c.claude()?.paths, Object.keys(files).sort());
  assert.equal(c.claude().base, c.r.sha, 'the base is the live commit the copy came from');
  for (const [rel, body] of Object.entries(files)) assert.equal(git(c.r.live, 'show', `${c.claude().head}:${rel}`), body.trim());
  c.untouched();
});

test('claude-config finish_card: paths narrows the change and names the rest', async (t) => {
  const c = await configFloor(t);
  const { cwd } = await c.start();
  c.edit({ [RULE]: 'v2\n', [HOOK]: 'v2\n' }, cwd);
  const res = await c.finish(cwd, { paths: [RULE] });
  assert.ok(!res.isError, res.text);
  assert.deepEqual(c.claude()?.paths, [RULE]);
  assert.ok(res.text.includes(HOOK), 'the answer names the file left out');
});

test('claude-config finish_card: an unchanged copy withdraws the change', async (t) => {
  const c = await configFloor(t);
  const { cwd } = await c.start();
  c.edit({ [RULE]: 'v2\n' }, cwd);
  await c.finish(cwd);
  assert.deepEqual(c.claude()?.paths, [RULE]);
  await c.sendBack();
  c.edit({ [RULE]: 'v1\n' }, cwd);
  const res = await c.finish(cwd);
  assert.ok(!res.isError, res.text);
  assert.equal(c.claude(), undefined);
  assert.equal(c.asks().length, 0);
  c.untouched();
});

// ── Routes ──

test('claude-config finish_card: failing tests are handed off from the copy, then the whole change goes to Lime', async (t) => {
  const c = await configFloor(t);
  assert.ok(c.f.hive.patchTask(ID, { steps: [{ title: 'tests', kind: 'code' }, { title: 'code', kind: 'code' }] }));
  const checked = [];
  c.f.hive.setRedOnBaseDeps({ run: async (...args) => { checked.push(args.slice(0, 3)); return null; } });
  c.f.hive.setTestsReadyObserver(async (_sender, cardId, ready) => {
    c.f.hive.settleTestsCheckpoint(cardId, 'Checkpoint: failing tests committed; implementing.', 'restart', ready.head);
    return { fired: true };
  });
  const { cwd } = await c.start();
  c.edit({ [HOOK_TEST]: 'red\n' }, cwd);
  const dirty = await c.finish(cwd, { uncovered: [] });
  assert.ok(dirty.isError);
  assert.match(dirty.text, /dirty files outside paths/);
  const sent = await c.finish(cwd, { uncovered: [], paths: [HOOK_TEST] });
  // The checkpoint settles at once here, so the done that goes with every handoff is already answered by the implement restart.
  assert.match(sent.text, /restarted you for the implement step/);
  const ready = c.card().testsReady;
  assert.equal(ready.worktree, cwd);
  assert.equal(ready.head, git(cwd, 'rev-parse', 'HEAD'));
  assert.deepEqual(checked, [[cwd, ready.head, ID]], 'the base check runs on the copy');
  assert.equal(git(cwd, 'diff', '--name-only', 'origin/main', ready.head), HOOK_TEST);
  assert.equal(c.claude(), undefined, 'tests alone propose nothing');
  assert.equal(git(c.r.live, 'for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/main', 'the branch stays in the copy');
  c.untouched();

  assert.equal((await c.start()).cwd, cwd, 'the implement session keeps the copy');
  c.edit({ [HOOK]: 'v2\n' }, cwd);
  const done = await c.finish(cwd);
  assert.ok(!done.isError, done.text);
  assert.deepEqual([...c.claude().paths].sort(), [HOOK, HOOK_TEST].sort());
  assert.ok(c.f.openReview(), 'a review is open');
  await c.verdict({ ...c.f.accept(), coverage: [1, 2].map((step) => ({ step, evidence: `${HOOK_TEST} covers it` })) });
  assert.equal(c.openAsks().length, 1);
  c.untouched();
  await c.answer('good');
  c.applied({ [HOOK]: 'v2\n', [HOOK_TEST]: 'red\n' });
});

test('claude-config done: a rules file goes to review and leaves main unmoved', async (t) => {
  const c = await configFloor(t);
  const change = await c.proposed({ [RULE]: 'v2\n' });
  assert.equal(change.route, 'lime');
  assert.equal(c.f.openReview().reviewOf.claudeHead, change.head);
  assert.equal(git(c.r.live, 'diff', '--name-only', c.r.sha, change.head), RULE);
  assert.equal(c.asks().length, 0, 'no ask before the review');
  assert.ok(!c.f.isDone());
  c.untouched();
});

test('claude-config done: a hook change carries its test', async (t) => {
  const c = await configFloor(t);
  const change = await c.proposed({ [HOOK]: 'v2\n', [HOOK_TEST]: 'assert True\n' });
  assert.equal(change.route, 'lime');
  assert.deepEqual(change.paths, [HOOK, HOOK_TEST]);
  await c.accept();
  assert.equal(c.openAsks().length, 1, 'Lime can be asked about both');
  await c.answer('good');
  c.applied({ [HOOK]: 'v2\n', [HOOK_TEST]: 'assert True\n' });
});

test('claude-config done: a claudeWritableDirs change lands on the review accept', async (t) => {
  const c = await configFloor(t);
  const change = await c.proposed({ [OPEN]: 'v2\n' });
  assert.equal(change.route, 'review');
  await c.accept();
  await c.f.until(() => c.claude().landed || c.claude().failed, 'the change to settle');
  assert.equal(c.claude().landed, change.head);
  assert.equal(read(c.r.live, OPEN), 'v2\n');
  assert.equal(c.asks().length, 0);
  assert.ok(c.f.isDone());
});

test('claude-config done: one file outside claudeWritableDirs sends the whole change to Lime', async (t) => {
  const c = await configFloor(t);
  const change = await c.proposed({ [OPEN]: 'v2\n', [RULE]: 'v2\n' });
  assert.equal(change.route, 'lime');
  await c.accept();
  assert.equal(c.openAsks().length, 1);
  for (const file of [OPEN, RULE]) assert.ok(c.ask().q.includes(file), file);
  c.untouched();
});

test('claude-config done: a change Lime could not be shown is refused before review', async (t) => {
  const cases = [
    ['too long', { [RULE]: 'a long line of text\n'.repeat(2000) }, /over 20000/],
    ['a hidden character', { [RULE]: 'v2 \u202e hidden\n' }, /invisible/],
    ['a path no route takes', { 'projects/x.md': 'v2\n' }, /projects\/x\.md/],
    ['outside the fence', { [HOOK]: 'v2\n' }, /fence/]
  ];
  for (const [name, files, why] of cases) {
    const c = await configFloor(t, { fence: ['~/.claude/rules/**', '~/.claude/projects/**'] });
    await c.refused(() => c.edited(files), why);
    assert.equal(c.f.openReview(), undefined, name);
    assert.equal(c.claude(), undefined, name);
    c.untouched();
  }
});

test('claude-config done: the small lane still needs review and approval', async (t) => {
  const c = await configFloor(t);
  c.f.hive.patchTask(ID, { lane: 'small' });
  await c.edited({ [RULE]: 'v2\n' }, {});
  assert.ok(c.f.openReview(), 'a review is open');
  assert.ok(!c.f.isDone());
  await c.accept();
  assert.equal(c.openAsks().length, 1);
  assert.ok(!c.f.isDone(), 'the accept does not close it');
  c.untouched();
});

// ── Repo work on the same card ──

test('claude-config done: a change for Lime is refused on a card with a repo branch', async (t) => {
  const c = await configFloor(t, { fence: null });
  const b = c.repoBranch();
  c.edit({ [RULE]: 'v2\n' });
  await c.refused(() => c.send([RULE], {}, { branches: [b.branch] }), /own card/);
  assert.equal(c.claude(), undefined);
  assert.equal(c.cardRef(), '', 'no commit is kept');
  assert.equal(git(c.f.repo, 'rev-parse', b.branch), b.head);
  c.untouched();
});

test('claude-config done: a repo branch that appears after the change is refused', async (t) => {
  const c = await configFloor(t, { fence: null });
  await c.proposed({ [RULE]: 'v2\n' });
  await c.sendBack();
  const b = c.repoBranch();
  await c.refused(() => c.send(undefined, {}, { branches: [b.branch] }), /paths \[\]/);
  await c.send([], {}, { branches: [b.branch] });
  assert.equal(c.claude(), undefined, 'the change is withdrawn');
  assert.ok(c.f.openReview(), 'the branch is reviewed');
  await c.accept();
  await c.f.settled();
  assert.ok(c.f.onBase(b.head), 'the branch merges as usual');
  c.untouched();
});

test('claude-config accept: a repo branch that appeared since the done stops the ask', async (t) => {
  const c = await configFloor(t, { fence: null });
  await c.proposed({ [RULE]: 'v2\n' });
  const b = c.repoBranch();
  const mails = c.mailCount(AGENT);
  await c.accept();
  c.failedOpen(mails);
  assert.ok(!c.claude().accepted);
  assert.equal(c.asks().length, 0);
  assert.equal(git(c.f.repo, 'rev-parse', b.branch), b.head);
  c.untouched();
});

// ── Stale copy ──

test('claude-config stale copy: refused at the done', async (t) => {
  const c = await configFloor(t);
  put(c.r.live, RULE, 'theirs\n');
  git(c.r.live, 'commit', '-qm', 'theirs', '--', RULE);
  await c.refused(() => c.edited({ [RULE]: 'mine\n' }), /fetch[^]*rebase/);
  assert.equal(c.claude(), undefined);
  assert.equal(c.f.openReview(), undefined);
  assert.equal(read(c.r.live, RULE), 'theirs\n');
});

// ── Send-back ──

test('claude-config send-back: the same files are refused and new files are reviewed', async (t) => {
  const c = await configFloor(t);
  const h1 = await c.proposed({ [RULE]: 'v2\n' });
  await c.sendBack();
  assert.equal(c.asks().length, 0);
  await c.send([RULE]);
  assert.equal(c.f.openReview(), undefined, 'the same files open no review');
  assert.equal((await c.refusals()).length, 1);
  c.assign(AGENT);
  const h2 = await c.proposed({ [RULE]: 'v3\n' });
  assert.notEqual(h2.head, h1.head);
  assert.equal(c.f.openReview().reviewOf.claudeHead, h2.head);
  assert.equal(c.asks().length, 0);
  c.untouched();
});

test('claude-config send-back: with no code change asked, the same files are reviewed again', async (t) => {
  const c = await configFloor(t);
  const h1 = await c.proposed({ [RULE]: 'v2\n' });
  await c.verdict({ ...c.f.sendBack(), noCodeChange: true });
  c.assign(AGENT);
  await c.send([RULE]);
  assert.equal(c.f.openReview()?.reviewOf.claudeHead, h1.head);
  assert.equal(c.asks().length, 0);
  c.untouched();
});

test('claude-config send-back: a new head needs its own review before Lime is asked', async (t) => {
  const c = await configFloor(t);
  await c.asked({ [RULE]: 'v2\n' });
  const h2 = await c.proposed({ [RULE]: 'v3\n' });
  assert.ok(c.asks()[0].dismissedAt, 'the ask of the first commit is dismissed');
  assert.ok(!h2.accepted);
  await c.sweep();
  assert.equal(c.openAsks().length, 0, 'no ask for a commit nobody reviewed');
  await c.accept();
  assert.equal(c.openAsks().length, 1);
  assert.equal(c.ask().configChange.head, h2.head);
  c.untouched();
});

test('claude-config done: refused while an approved change is being applied', async (t) => {
  const c = await configFloor(t);
  await c.asked({ [RULE]: 'v2\n' });
  c.died(false);
  c.edit({ [RULE]: 'v3\n' });
  await c.refused(() => c.send([RULE]), /being applied/);
  await c.sweep();
  c.applied({ [RULE]: 'v2\n' });
});

test('claude-config done: a symlink in the copy is refused', async (t) => {
  const c = await configFloor(t);
  const secret = path.join(c.r.base, 'secret');
  fs.writeFileSync(secret, 'key\n');
  fs.rmSync(path.join(c.copy, RULE));
  fs.symlinkSync(secret, path.join(c.copy, RULE));
  await c.refused(() => c.send([RULE]), /symlink/);
  assert.equal(c.claude(), undefined);
});
