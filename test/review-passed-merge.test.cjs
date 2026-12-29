'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const TOKENS = { net: 'lower', adds: 'nothing', removes: 'one Boss turn per stale-base merge', payer: 'boss', reason: 'the second review pass is gone' };
const COVERAGE = [{ step: 1, evidence: 'abc123 test t1' }, { step: 2, evidence: 'def456 test t2' }];
const GREEN = '# tests 12\n# pass 12\n# fail 0';

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const put = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const commit = (dir, rel, text) => {
  put(dir, rel, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

function makeRepos(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-review-passed-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'src/feature.txt', 'feature work\n');
  return { tmp, repo, scratch, wt, base: git('-C', repo, 'rev-parse', 'HEAD') };
}

async function floor(t, repos, { review = {}, card = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-review-passed-floor-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') } });
  hive.setApprovedMergeDeps({ scratchRoot: repos.scratch, cleanup: () => false });
  const reviewed = git('-C', repos.wt, 'rev-parse', 'HEAD');
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }], dependsOn: [],
    createdAt: '2026-11-30T00:00:00Z', brief: 'feature built on w1/feature', notes: 'worker done\nawaiting boss merge',
    reviewPassed: { repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head: reviewed, tokens: TOKENS, coverage: COVERAGE, ...review },
    ...card
  }]);
  const get = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const workerDone = async (body, subject = 'c rebased') => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', `done-${Date.now()}.json`),
      JSON.stringify({ to: 'boss', act: 'done', subject, body }));
    await hive.routeSettled();
  };
  const head = () => git('-C', repos.repo, 'rev-parse', 'HEAD');
  const log = () => {
    hive.flushWritesSync();
    return logText(hive).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const bossMail = () => hive.inbox('god-1').filter((m) => m.from !== 'w1');
  return { hive, home, get, workerDone, head, log, bossMail, reviewed };
}

// ── Recording the passed review ──────────────────────────────────────────────

const plan = (isBoss, body) => planTaskMessage({ act: 'task-patch', sender: isBoss ? 'god-1' : 'w1', isBoss, tasks: [{ id: 'c', status: 'blocked', assignee: 'w1', project: 'PokeCamp' }], now: '2026-11-30T00:00:00Z', body: { id: 'c', ...body } });
const RP = { repo: '/r/main', worktree: '/s/w1/wt', branch: BRANCH, target: TARGET, head: '0123456789abcdef0123456789abcdef01234567' };

test('the Boss records a passed review on a card; a worker cannot', () => {
  const ok = plan(true, { reviewPassed: { ...RP, tokens: TOKENS, coverage: COVERAGE } });
  assert.equal(ok.ok, true, ok.reason);
  assert.deepEqual(ok.patch.reviewPassed.head, RP.head);
  assert.deepEqual(ok.patch.reviewPassed.tokens, TOKENS);
  assert.equal(plan(false, { reviewPassed: RP }).ok, false, 'worker refused');
  assert.equal(plan(true, { reviewPassed: null }).ok, true, 'null clears it');
});

test('a malformed passed review is refused', () => {
  for (const bad of [{ ...RP, head: 'zzz' }, { ...RP, push: true }, { ...RP, repo: 'relative' }, { ...RP, target: '' }, { ...RP, tokens: 5 }]) {
    assert.equal(plan(true, { reviewPassed: bad }).ok, false, JSON.stringify(bad));
  }
});

test('recording a passed review names missing coverage for a step updated by the same patch', () => {
  const result = plan(true, {
    steps: [{ title: 'Add regression coverage', kind: 'code' }, { title: 'Wire merge validation', kind: 'code' }],
    reviewPassed: { ...RP, coverage: COVERAGE.slice(0, 1) }
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /reviewPassed coverage is missing step 2 \(Wire merge validation\)/);
});

// ── A rebase-only change merges without a second Boss pass ──────────────────

test('target moved, worker rebased with no content change and a green suite: the harness merges and closes', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  const rebased = git('-C', repos.wt, 'rev-parse', 'HEAD');
  assert.notEqual(rebased, f.reviewed);
  await f.workerDone(`c rebased: branch ${BRANCH} @ ${rebased} onto ${TARGET}.\n${GREEN}`);
  assert.equal(f.head(), rebased, 'fast-forwarded the rebased tip');
  const card = f.get();
  assert.equal(card.status, 'done');
  assert.ok(card.result.includes('removes one Boss turn per stale-base merge') && card.result.includes('Coverage 1: abc123 test t1'), 'the Boss review lines are carried into the result');
  assert.equal(card.reviewPassed, undefined, 'the spent record is cleared');
  const row = f.log().find((e) => e.kind === 'review-passed-merge');
  assert.ok(row, 'a log row');
  assert.equal(row.id, 'c');
  assert.equal(row.head, rebased);
  assert.equal(row.reviewedHead, f.reviewed);
  const fyi = f.bossMail().filter((m) => m.act === 'inform' && /review passed|rebase/i.test(`${m.subject} ${m.body}`));
  assert.equal(fyi.length, 0, 'the merge is logged, not mailed to the Boss');
});

test('the worker branch already fast-forwards at the reviewed head: also merges', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  await f.workerDone(`c done: branch ${BRANCH} @ ${f.reviewed}.\n${GREEN}`);
  assert.equal(f.head(), f.reviewed);
  assert.equal(f.get().status, 'done');
});

for (const { name, subject, body, secondHeld, otherAssignee = 'w1', merges } of [
  { name: 'subject takes precedence over the second reviewed card in test evidence', subject: 'c rebased', body: 'Test selection: card-other', secondHeld: true, merges: true },
  { name: 'implementation declaration takes precedence over the second reviewed card in test evidence', subject: 'Rebase complete', body: 'Implemented c after rebasing.\nTest selection: card-other', secondHeld: true, merges: true },
  { name: 'an explicit target without a passed review leaves the only passed review parked', subject: 'card-other rebased', body: 'Test selection: c', secondHeld: false, merges: false },
  { name: 'conflicting explicit targets leave the only passed review parked', subject: 'c rebased', body: 'Implemented card-other.', secondHeld: false, merges: false },
  { name: 'a card id in the subject selects one of two passed reviews', subject: 'c rebase complete', body: 'Rebased the branch.', secondHeld: true, merges: true },
  { name: 'an unnamed Done still retries the only passed review among blocked cards', subject: 'Rebase complete', body: 'Rebase finished.', secondHeld: false, merges: true },
  { name: "another worker's explicit target leaves the only passed review parked", subject: 'card-other rebased', body: 'Test selection: c', secondHeld: false, otherAssignee: 'w2', merges: false }
]) {
  test(`passed review: ${name}`, async (t) => {
    const repos = makeRepos(t);
    const f = await floor(t, repos);
    const held = f.get();
    f.hive.writeTasks([held, {
      ...held, id: 'card-other', assignee: otherAssignee, reviewPassed: secondHeld ? held.reviewPassed : undefined
    }]);
    commit(repos.repo, 'other.txt', 'target moved\n');
    const before = f.head();
    git('-C', repos.wt, 'rebase', '-q', TARGET);
    const rebased = git('-C', repos.wt, 'rev-parse', 'HEAD');

    await f.workerDone(`${body}\n${GREEN}`, subject);

    assert.equal(f.head(), merges ? rebased : before);
    assert.equal(f.get().status, merges ? 'done' : 'blocked');
    assert.deepEqual(f.get().reviewPassed, merges ? undefined : held.reviewPassed);
    const other = f.hive.tasks().tasks.find((x) => x.id === 'card-other');
    assert.equal(other.status, 'blocked');
    assert.deepEqual(other.reviewPassed, secondHeld ? held.reviewPassed : undefined);
  });
}

// ── Everything else falls back to a normal Boss review ───────────────────────

test('a stored review missing coverage names the step and falls back before merging', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, {
    card: { steps: [{ title: 'Write tests', kind: 'code' }, { title: 'Ship the fix', kind: 'code' }] },
    review: { coverage: COVERAGE.slice(0, 1) }
  });
  await f.workerDone(`c rebased: branch ${BRANCH}.\n${GREEN}`);
  await f.hive.flushWrites();

  assert.equal(f.head(), repos.base);
  assert.equal(f.get().status, 'blocked');
  assert.ok(f.get().reviewPassed);
  const row = f.log().find((entry) => entry.kind === 'review-passed-fallback');
  assert.match(row?.reason ?? '', /reviewPassed coverage is missing step 2 \(Ship the fix\)/);
});

async function fallsBack(t, mutate, body = GREEN) {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'moved\n');
  const before = f.head();
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  mutate(repos);
  await f.workerDone(`c rebased: branch ${BRANCH}.\n${body}`);
  assert.equal(f.head(), before, 'nothing merged');
  assert.equal(f.get().status, 'blocked', 'the card stays for the Boss');
  assert.ok(f.get().reviewPassed, 'the record is kept');
  assert.ok(f.log().some((e) => e.kind === 'review-passed-fallback'), 'the fallback is logged');
  assert.ok(!f.log().some((e) => e.kind === 'review-passed-merge'));
  return f;
}

test('a commit added beyond the rebase falls back to Boss review', async (t) => {
  await fallsBack(t, (r) => commit(r.wt, 'src/extra.txt', 'not reviewed\n'));
});

test('a rebase that changed a reviewed hunk (amended content) falls back to Boss review', async (t) => {
  await fallsBack(t, (r) => {
    put(r.wt, 'src/feature.txt', 'feature work, resolved differently\n');
    git('-C', r.wt, 'commit', '-qa', '--amend', '--no-edit');
  });
});

test('a done without a verbatim green suite falls back to Boss review', async (t) => {
  await fallsBack(t, () => {}, 'rebased, tests look fine');
  await fallsBack(t, () => {}, '# tests 12\n# pass 11\n# fail 1');
});

test('a card with no recorded passed review is untouched by a rebase done', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { card: { reviewPassed: undefined } });
  commit(repos.repo, 'other.txt', 'moved\n');
  const before = f.head();
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  await f.workerDone(`c rebased: branch ${BRANCH}.\n${GREEN}`);
  assert.equal(f.head(), before);
  assert.equal(f.get().status, 'blocked');
  assert.ok(!f.log().some((e) => /^review-passed/.test(e.kind)));
});

// ── The merge review range: old target tip to the new head of this merge ───

test('a review-passed merge hands the merge review listener the old target tip as the review base', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const seen = [];
  f.hive.setMergeReviewListener((m) => seen.push(m));
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  const oldTip = git('-C', repos.repo, 'rev-parse', 'HEAD');
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  const rebased = git('-C', repos.wt, 'rev-parse', 'HEAD');
  await f.workerDone(`c rebased: branch ${BRANCH} @ ${rebased} onto ${TARGET}.\n${GREEN}`);
  assert.equal(f.head(), rebased);
  assert.equal(seen.length, 1, 'one merge, one listener call');
  assert.equal(seen[0].head, rebased);
  assert.equal(seen[0].before, oldTip, 'the review range starts at the target tip before this merge');
});

// ── The note and the fallback say what happened (card 2170) ──────────────────

test('target moved and the worker did not rebase: the reviewed commit is cherry-picked, and the note and log say so', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'target moved\n');
  const before = f.head();
  f.workerDone(`c done: branch ${BRANCH} @ ${f.reviewed}.\n${GREEN}`);
  await f.hive.approvedRunsIdle();
  assert.notEqual(f.head(), before, 'the reviewed commit landed on the moved target');
  assert.equal(f.get().status, 'done');
  assert.match(f.get().notes, /cherry-picked/);
  assert.doesNotMatch(f.get().notes, /fast-forwarded/, 'a pick is not reported as a fast-forward');
  assert.equal(f.log().find((e) => e.kind === 'review-passed-merge').mode, 'cherry-pick');
});

test('a rebased branch that fast-forwards logs the fast-forward mode', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  f.workerDone(`c done: branch ${BRANCH} @ ${f.reviewed}.\n${GREEN}`);
  assert.equal(f.get().status, 'done');
  assert.match(f.get().notes, /fast-forwarded/);
  assert.equal(f.log().find((e) => e.kind === 'review-passed-merge').mode, 'fast-forward');
});

test('a reviewed branch the target already holds is reported as found, not fast-forwarded', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  // The target already holds the reviewed change as its own commit (picked by hand after it moved), so the merge finds it there.
  commit(repos.repo, 'other.txt', 'target moved\n');
  git('-C', repos.repo, 'cherry-pick', f.reviewed);
  const before = f.head();
  f.workerDone(`c done: branch ${BRANCH} @ ${f.reviewed}.\n${GREEN}`);
  await f.hive.approvedRunsIdle();
  assert.equal(f.get().status, 'done', f.get().notes + '\n' + JSON.stringify(f.bossMail().map((m) => m.subject)));
  assert.match(f.get().notes, /already in/);
  assert.doesNotMatch(f.get().notes, /fast-forwarded/, 'nothing moved, so nothing was fast-forwarded');
  assert.equal(f.head(), before, 'the target is untouched');
  assert.equal(f.log().find((e) => e.kind === 'review-passed-merge').mode, 'already-merged');
});

test('a passed review whose commit conflicts with the moved target falls back with the conflict as the reason', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  commit(repos.repo, 'src/feature.txt', 'target side\n');
  const before = f.head();
  f.workerDone(`c done: branch ${BRANCH} @ ${f.reviewed}.\n${GREEN}`);
  await f.hive.approvedRunsIdle();
  assert.equal(f.head(), before, 'nothing merged');
  assert.equal(f.get().status, 'blocked');
  const fb = f.log().filter((e) => e.kind === 'review-passed-fallback').at(-1);
  assert.match(fb.reason, /conflict/, 'the reason names the conflict');
  assert.doesNotMatch(fb.reason, /still does not fast-forward/);
});

test('cleanup on: a branch rebased after the review and picked with drifted context loses its worktree', async (t) => {
  const repos = makeRepos(t);
  const lines = (changed) => Array.from({ length: 10 }, (_, i) => changed[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';
  commit(repos.repo, 'src/lines.txt', lines({}));
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  commit(repos.wt, 'src/lines.txt', lines({ 5: 'the worker changed this' }));
  const f = await floor(t, repos);
  f.hive.setApprovedMergeDeps({ scratchRoot: repos.scratch, cleanup: () => true });
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  commit(repos.repo, 'src/lines.txt', lines({ 3: 'someone else changed this' }));

  await f.workerDone(`c done: branch ${BRANCH} rebased.\n${GREEN}`);
  await f.hive.approvedRunsIdle();
  assert.equal(f.hive.tasks().tasks.find((x) => x.id === 'c').status, 'done');
  assert.match(git('-C', repos.repo, 'cherry', TARGET, BRANCH), /^\+ /m, 'the drifted context leaves a commit with no patch-id twin');
  assert.ok(!fs.existsSync(repos.wt), JSON.stringify(f.log().filter((r) => /cleanup/.test(r.kind))));
});

// ── A passed review survives its card's wait ─────────────────────────────────
const UNTIL = '2099-01-01T00:00:00Z';
const PARK = { kind: 'date', until: UNTIL, at: '2026-11-30T00:00:00Z' };
const pooled = { status: 'doing', assignment: 'pool', tokens: TOKENS };
const campFloor = async (t, repos, card) => {
  const f = await floor(t, repos, { card });
  f.hive.setFfMergeDeps({ repos: { Camp: repos.repo } });
  return f;
};
const patch = (f, fields) => f.hive.writeTasks(f.hive.tasks().tasks.map((c) => (c.id === 'c' ? { ...c, ...fields } : c)));

test('an accepted card parked by its worker keeps the review and merges at the same head after the park', { timeout: 120000 }, async (t) => {
  const repos = makeRepos(t);
  stageCampSuite(repos.wt);
  git('-C', repos.wt, 'add', 'test');
  git('-C', repos.wt, 'commit', '-q', '-m', 'suite');
  const f = await campFloor(t, repos, pooled);
  patch(f, { workerWait: PARK });
  assert.equal(f.get().releasedBy, 'w1', 'the park released the card to the pool');
  await f.hive.settleStalePassedReviews();
  assert.equal(f.get().reviewPassed?.head, f.reviewed, 'the review stays while parked');
  patch(f, { workerWait: undefined });
  await f.hive.settleStalePassedReviews();
  assert.equal(f.get().assignee, 'w1');
  await f.workerDone(`c: branch ${BRANCH} @ ${f.reviewed} onto ${TARGET}.\n${GREEN}`);
  // The replayed done runs the Camp suite off the router pass.
  while (f.get().status !== 'done' && !t.signal.aborted) { await new Promise((r) => setImmediate(r)); await f.hive.routeSettled(); }
  assert.equal(f.get().status, 'done', 'merged with no new review');
  assert.equal(f.head(), f.reviewed);
});

for (const [name, wait] of [
  ['a boss-triage hold', { bossTriage: { at: '2026-11-30T00:00:00Z', reason: 'held' } }],
  ['an open ask', { humanQA: [{ q: 'ship it?', askedAt: '2026-11-30T00:00:00Z' }] }],
  ['an unfinished dependency', { dependsOn: ['other'] }]
]) {
  test(`an accepted pool card with ${name} keeps its review`, async (t) => {
    const repos = makeRepos(t);
    const f = await campFloor(t, repos, { status: 'todo', assignment: 'pool', assignee: '' });
    f.hive.writeTasks([...f.hive.tasks().tasks.map((c) => ({ ...c, ...wait })), { id: 'other', title: 'Other', status: 'todo', project: 'PokeCamp' }]);
    await f.hive.settleStalePassedReviews();
    assert.equal(f.get().reviewPassed?.head, f.reviewed);
  });
}

for (const [name, wait, over] of [
  ['a boss-triage hold', { bossTriage: { at: '2026-11-30T00:00:00Z', reason: 'held' } }, { bossTriage: undefined }],
  ['an open ask', { humanQA: [{ q: 'ship it?', askedAt: '2026-11-30T00:00:00Z' }] }, { humanQA: [{ q: 'ship it?', askedAt: '2026-11-30T00:00:00Z', a: 'yes', answeredAt: '2026-11-30T01:00:00Z' }] }],
  ['an unfinished dependency', { dependsOn: ['other'] }, { dependsOn: [] }]
]) {
  test(`when ${name} ends on an ownerless accepted card, the branch holder gets it back with the review`, async (t) => {
    const repos = makeRepos(t);
    const f = await campFloor(t, repos, { status: 'todo', assignment: 'pool', assignee: '' });
    f.hive.writeTasks([...f.hive.tasks().tasks.map((c) => ({ ...c, ...wait })), { id: 'other', title: 'Other', status: 'todo', project: 'PokeCamp' }]);
    patch(f, over);
    await f.hive.settleStalePassedReviews();
    assert.equal(f.get().assignee, 'w1');
    assert.equal(f.get().reviewPassed?.head, f.reviewed);
  });
}

test('a landed review that leaves steps to do is cleared, not handed back', async (t) => {
  const repos = makeRepos(t);
  const f = await campFloor(t, repos, pooled);
  patch(f, { steps: [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }], workerWait: PARK });
  git('-C', repos.repo, 'update-ref', `refs/heads/${TARGET}`, f.reviewed);
  patch(f, { workerWait: undefined, assignee: '' });
  f.hive.writeTasks(f.hive.tasks().tasks.map((c) => (c.id === 'c' ? { ...c, status: 'todo', assignee: '', releasedBy: 'w1' } : c)));
  await f.hive.settleStalePassedReviews();
  assert.equal(f.get().reviewPassed, undefined);
});

test('a park that ends while its worker is off keeps the review until the worker is back', async (t) => {
  const repos = makeRepos(t);
  const f = await campFloor(t, repos, pooled);
  let off = true;
  f.hive.setPoolWorkerUnavailableSource((id) => off && id === 'w1');
  patch(f, { workerWait: PARK });
  patch(f, { workerWait: undefined });
  await f.hive.settleStalePassedReviews();
  assert.equal(f.get().reviewPassed?.head, f.reviewed);
  off = false;
  await f.hive.settleStalePassedReviews();
  assert.equal(f.get().assignee, 'w1');
  assert.equal(f.get().reviewPassed?.head, f.reviewed);
});

test('a park that ends while its worker is busy keeps the review until the worker is free again', async (t) => {
  const repos = makeRepos(t);
  const f = await campFloor(t, repos, pooled);
  f.hive.setLiveAgentSource(() => ['w1']);
  patch(f, { workerWait: PARK });
  const next = { id: 'next', title: 'Next', status: 'doing', assignee: 'w1', assignment: 'pool', project: 'PokeCamp', kind: 'code' };
  f.hive.writeTasks([...f.hive.tasks().tasks, next]);
  patch(f, { workerWait: undefined });
  await f.hive.settleStalePassedReviews();
  assert.equal(f.get().reviewPassed?.head, f.reviewed, 'kept while the worker is busy');
  assert.ok(!f.get().assignee);
  f.hive.writeTasks(f.hive.tasks().tasks.map((c) => (c.id === 'next' ? { ...c, status: 'done' } : c)));
  await f.hive.settleStalePassedReviews();
  assert.equal(f.get().assignee, 'w1', 'given back once free');
  assert.equal(f.get().reviewPassed?.head, f.reviewed);
});
