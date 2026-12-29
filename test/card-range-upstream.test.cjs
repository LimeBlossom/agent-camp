'use strict';

// A card cut from origin/<target> while the local <target> is behind: the gates judge the card's own commits, never the
// upstream commits in between. Real git: a bare origin, Camp's clone, and a second clone that pushes other people's work.
require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { renderableRepo, commitEdits, bossPromptGrows, toolCodeOnly } = require('../test-support/renderable-repo.cjs');

const { cardNeedsVisualVerdict, hasValidVisualPass, sha256File } = loadTs('src/main/visualVerdict.ts');
const { pathsOutsideFence } = loadTs('src/main/mergeFence.ts');
const { attemptApprovedMerge, branchChangedFiles, limeApprovalCoverage, limeApprovalFor, limeApprovalNewCommits, samePatches } = loadTs('src/main/approvedMerge.ts');
const { addsNothingPastApproval } = loadTs('src/main/promptPricing.ts');
const { changedTests } = loadTs('src/main/redOnBase.ts');
const { runDonePrecheck } = loadTs('src/main/donePrecheck.ts');
const { mergePreflight } = loadTs('src/main/mergePreflight.ts');
const { cardReviewPassedAtTip, deriveDiffTokens, promptTextDelta } = loadTs('src/main/harnessFfMerge.ts');
const { verdictOnlyStep } = loadTs('src/main/hiveVerdictOnly.ts');
const { sizeSkipStep } = loadTs('src/main/hiveSizeSkip.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
const { cardBase, cardRevs } = loadTs('src/main/cardRange.ts');

const TARGET = 'master';
const UPSTREAM = 'refs/remotes/origin/' + TARGET;
const BRANCH = 'w1/card';
const SCRIPT = { 'src/Card.cs': 'class Card {}\n' };
const PASSING_TEST = "require('node:test')('ok', () => {});\n";
const RED_TEST = "require('node:test')('red', () => { throw new Error('not the card'); });\n";
/** Other people's commit on the upstream: art, a stray file and a red test, so each gate has something to blame on the card. */
const UPSTREAM_WORK = { 'Assets/Art/Other.png': 'png\n', 'notes.log': 'log\n', 'test/other.test.cjs': RED_TEST };

const rawGit = (cwd, args, input) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-C', cwd, ...args], { encoding: 'utf8', input });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};
function git(cwd, ...args) {
  const r = rawGit(cwd, args);
  assert.equal(r.status, 0, args.join(' ') + ': ' + r.stderr);
  return r.stdout.trim();
}
function commit(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
    git(dir, 'add', '-f', rel);
  }
  git(dir, 'commit', '-qm', Object.keys(files).join(' '));
  return git(dir, 'rev-parse', 'HEAD');
}

/** repo has TARGET checked out one upstream commit behind; wt holds BRANCH, cut from the upstream, with `card` committed. */
function fixture(t, card) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-card-range-'));
  t.after(() => rmTree(tmp));
  const origin = path.join(tmp, 'origin.git');
  const repo = path.join(tmp, 'camp');
  const other = path.join(tmp, 'other');
  const wt = path.join(tmp, 'wt');
  git(tmp, 'init', '-q', '--bare', '-b', TARGET, origin);
  git(tmp, 'clone', '-q', origin, repo);
  git(repo, 'checkout', '-q', '-B', TARGET);
  const local = commit(repo, { 'src/Base.cs': 'class Base {}\n' });
  git(repo, 'push', '-q', '-u', 'origin', TARGET);
  git(tmp, 'clone', '-q', origin, other);
  const pushUpstream = (files) => {
    const sha = commit(other, files);
    git(other, 'push', '-q', 'origin', TARGET);
    git(repo, 'fetch', '-q', 'origin');
    return sha;
  };
  const upstream = pushUpstream(UPSTREAM_WORK);
  git(repo, 'worktree', 'add', '-q', '--no-track', '-b', BRANCH, wt, UPSTREAM);
  const head = commit(wt, card);
  assert.equal(git(repo, 'rev-parse', TARGET), local, 'fixture: the local target is behind its upstream');
  return { tmp, repo, wt, head, local, upstream, pushUpstream };
}

const visualCard = { id: 'c687', kind: 'code', project: 'GravityTactics', branch: BRANCH };
const needsVerdict = (f, gitCmd) => cardNeedsVisualVerdict(visualCard, { repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head: f.head }, gitCmd);
const refsOf = (f) => git(f.repo, 'for-each-ref', '--format=%(refname) %(objectname)');

test('local target behind its upstream: art on the upstream does not make a script-only card visual', (t) => {
  assert.equal(needsVerdict(fixture(t, SCRIPT)), false);
});

test('local target behind its upstream: a png the card adds under Assets/ still needs a verdict', (t) => {
  assert.equal(needsVerdict(fixture(t, { ...SCRIPT, 'Assets/Art/Mine.png': 'png\n' })), true);
});

test('a local target that also holds an unpushed commit: only the card\'s own files are judged', (t) => {
  const f = fixture(t, SCRIPT);
  commit(f.repo, { 'Assets/Art/Local.png': 'png\n' });
  assert.equal(needsVerdict(f), false);
});

test('no upstream, or a tracking ref that is gone: the card is judged past the local target', (t) => {
  const f = fixture(t, SCRIPT);
  git(f.repo, 'update-ref', '-d', UPSTREAM);
  assert.equal(needsVerdict(f), true, 'tracking ref gone: everything past the local target counts');
  git(f.repo, 'branch', '--unset-upstream', TARGET);
  assert.equal(needsVerdict(f), true, 'no upstream: everything past the local target counts');
  git(f.repo, 'merge', '-q', '--ff-only', f.upstream);
  assert.equal(needsVerdict(f), false, 'no upstream, local target caught up: only the script counts');
});

test('any git read that fails makes the visual gate fail closed', (t) => {
  const f = fixture(t, SCRIPT);
  for (const broken of ['for-each-ref', 'merge-base', 'diff']) {
    const gitCmd = (cwd, args) => (args[0] === broken ? { status: 128, stdout: '', stderr: 'fatal' } : rawGit(cwd, args));
    assert.equal(needsVerdict(f, gitCmd), true, broken);
  }
});

test('the visual gate moves no ref and never fetches', (t) => {
  const f = fixture(t, SCRIPT);
  const before = refsOf(f);
  const ran = [];
  assert.equal(needsVerdict(f, (cwd, args) => { ran.push(args[0]); return rawGit(cwd, args); }), false);
  assert.deepEqual([...new Set(ran)].sort(), ['diff', 'for-each-ref', 'merge-base']);
  assert.equal(refsOf(f), before);
});

test('merge fence: upstream files are not outside the card\'s fence, its own are', (t) => {
  const f = fixture(t, SCRIPT);
  assert.deepEqual(pathsOutsideFence(f.repo, TARGET, ['src/**'], BRANCH), { paths: [] });
  assert.deepEqual(pathsOutsideFence(f.repo, TARGET, ['docs/**'], BRANCH), { paths: ['src/Card.cs'] });
  assert.match(pathsOutsideFence(f.repo, TARGET, ['src/**'], 'no-such-rev').error, /git diff for fence check failed/);
});

test('changed-file gates list the card\'s files; a head already on the upstream keeps its files', (t) => {
  const f = fixture(t, SCRIPT);
  assert.deepEqual(branchChangedFiles(f.wt, BRANCH, f.head), ['src/Card.cs']);
  git(f.wt, 'push', '-q', 'origin', BRANCH + ':' + TARGET);
  assert.ok(branchChangedFiles(f.wt, BRANCH, f.head).includes('src/Card.cs'));
});

test('tests-first check: a test the upstream added is not the card\'s test', async (t) => {
  const f = fixture(t, { ...SCRIPT, 'test/card.test.cjs': PASSING_TEST });
  assert.deepEqual(await changedTests(f.wt, f.head), { base: f.upstream, files: ['test/card.test.cjs'] });
});

test('done precheck: a red test the upstream added does not refuse the card', async (t) => {
  const f = fixture(t, { ...SCRIPT, 'test/card.test.cjs': PASSING_TEST });
  const tmpRoot = path.join(f.tmp, 'tmp');
  fs.mkdirSync(tmpRoot);
  const job = { repo: f.repo, branch: BRANCH, head: f.head, target: TARGET, targetHead: f.local, lane: 'camp' };
  const v = await runDonePrecheck(job, { tmpRoot, staticTests: [] });
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /# tests 1 # pass 1 # fail 0/);
});

test('merge preflight: a stray file the upstream added is not the card\'s', (t) => {
  const f = fixture(t, SCRIPT);
  const r = mergePreflight({ repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, skipTests: true });
  const stray = r.checks.find((c) => c.name === 'no-stray-files');
  assert.equal(stray?.status, 'pass', JSON.stringify(stray));
});

test('token cost: prompt text the upstream added is not priced on the card', (t) => {
  // The first commit stands in for upstream work: the tracking ref moves onto it while lime/local stays behind.
  const r = renderableRepo(t, bossPromptGrows);
  git(r.repo, 'update-ref', 'refs/remotes/origin/lime/local', r.head);
  commitEdits(r.wt, toolCodeOnly);
  assert.equal(promptTextDelta(r.repo, 'lime/local', r.branch), 0);
  assert.equal(deriveDiffTokens(r.repo, 'lime/local', r.branch)?.net, 'same');
});

/** The HiveManager surface the done's review-skip steps read, over real git. */
function hiveOver(f, card) {
  return {
    logged: [], skippedDones: new Map(), sizeMeasured: new Set(), sizeSkipDeps: {},
    gitPends: (_at, run) => { run(); return false; },
    gitRead: rawGit,
    reviewMergeInfo: () => ({ repo: f.repo, worktree: f.wt, branch: BRANCH, head: f.head, target: TARGET }),
    reviewerId: () => 'reviewer',
    readLedger: () => [card],
    resolveBranchHead: () => f.head,
    sizeSkipCtx: (_card, sender) => ({ sender, limeApproval: false, owed: 0 }),
    appendLog(row) { this.logged.push(row); }
  };
}

test('size skip: a one-line card is measured without the upstream\'s files', (t) => {
  const f = fixture(t, { 'src/Base.cs': 'class Base {}\n// card\n' });
  const card = { id: 'c1', status: 'doing', assignee: 'w1' };
  const hive = hiveOver(f, card);
  assert.equal(sizeSkipStep.call(hive, card, { from: 'w1' }, 'done.json', 0, false), 'skip');
  assert.deepEqual(hive.logged, [{ kind: 'review-skipped-small', id: 'c1', head: f.head, lines: 1, files: 1 }]);
});

test('verdict-only done: upstream files do not send a scratch-only branch to review', (t) => {
  const f = fixture(t, { 'docs/measurements/look.md': 'PASS\n' });
  const card = { id: 'c1', kind: 'visual-judgment' };
  // 'hold' (no PASS recorded) is past the file check; counting the upstream's files gives 'review'.
  assert.equal(verdictOnlyStep.call(hiveOver(f, card), card, { from: 'w1' }, 0), 'hold');
});

/** The upstream gains `files`, then the branch is rebased onto it while the local target stays behind. Returns the new tip. */
function rebaseOntoNewer(f, files) {
  const before = git(f.wt, 'rev-parse', 'HEAD');
  git(f.wt, 'rebase', '-q', f.pushUpstream(files));
  const tip = git(f.wt, 'rev-parse', 'HEAD');
  assert.notEqual(tip, before, 'fixture: the rebase made a new tip');
  assert.equal(git(f.repo, 'rev-parse', TARGET), f.local, 'fixture: the local target is still behind');
  return tip;
}

/** Whether a review accepted at `judged` covers the branch tip, as the router and as the merge gate read it. */
function reviewCovers(f, judged) {
  const head = git(f.wt, 'rev-parse', 'HEAD');
  const card = { id: 'c1', project: 'PokeCamp', branch: BRANCH, reviewPassed: { repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head: judged, step: 1 } };
  return {
    router: HiveManager.prototype.reviewPassedCoversTip.call({ gitRead: rawGit }, { head: judged }, { repo: f.repo, head, target: TARGET }),
    mergeGate: cardReviewPassedAtTip(card, { repos: { Camp: f.repo }, bases: { Camp: TARGET } })
  };
}

test('a passed review still covers the card after a rebase onto newer upstream commits', (t) => {
  const f = fixture(t, SCRIPT);
  rebaseOntoNewer(f, { 'src/Newer.cs': 'class Newer {}\n' });
  assert.deepEqual(reviewCovers(f, f.head), { router: true, mergeGate: true });
  commit(f.wt, { 'src/Unreviewed.cs': 'class Unreviewed {}\n' });
  assert.deepEqual(reviewCovers(f, f.head), { router: false, mergeGate: false }, 'a commit added after the review is not covered');
});

test('a passed review still covers a rebase whose newer upstream commit changed the lines around the work', (t) => {
  const f = fixture(t, SCRIPT);
  const lines = (over) => Array.from({ length: 12 }, (_, i) => over[i + 1] ?? `// line ${i + 1}`).join('\n') + '\n';
  rebaseOntoNewer(f, { 'src/Lines.cs': lines({}) });
  const judged = commit(f.wt, { 'src/Lines.cs': lines({ 6: '// the card' }) });
  rebaseOntoNewer(f, { 'src/Lines.cs': lines({ 4: '// upstream moved' }) });
  assert.deepEqual(reviewCovers(f, judged), { router: true, mergeGate: true });
  commit(f.wt, { 'src/Lines.cs': lines({ 4: '// upstream moved', 6: '// the card', 9: '// unreviewed' }) });
  assert.deepEqual(reviewCovers(f, judged), { router: false, mergeGate: false }, 'an edit made after the rebase is not covered');
});

/** Whether a visual PASS judged at the fixture's head holds at `tip`. */
function visualPassAt(f, tip) {
  const imagePath = path.join(f.tmp, 'judged.png');
  fs.writeFileSync(imagePath, 'judged-bytes');
  const visualVerdict = { verdict: 'PASS', by: 'snivy', head: f.head, imagePath, imageSha256: sha256File(imagePath), at: '2026-12-22T13:00:00Z', question: 'Does it read?', depicts: 'none: flame effect' };
  return hasValidVisualPass({ ...visualCard, visualVerdict }, tip, { repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head: tip });
}

test('a visual PASS carries over a rebase onto newer upstream commits that touch no picture source', (t) => {
  const f = fixture(t, SCRIPT);
  const tip = rebaseOntoNewer(f, { 'src/Newer.cs': 'class Newer {}\n' });
  const pass = visualPassAt(f, tip);
  assert.equal(pass.ok, true, pass.reason);
  assert.deepEqual(pass.carried, { from: f.head, to: tip });
});

test('a visual PASS carries over newer upstream art the card does not change: that art is not the card\'s', (t) => {
  const f = fixture(t, SCRIPT);
  const pass = visualPassAt(f, rebaseOntoNewer(f, { 'Assets/Art/Newer.png': 'png\n' }));
  assert.equal(pass.ok, true, pass.reason);
});

/** The jobs a pre-merge review of the card's head hands the reviewer. */
async function reviewJobs(f) {
  const jobs = [];
  let stored = {};
  const reviewer = new MergeReviewer({
    repos: () => [f.repo], enabled: () => true, now: () => 0,
    git: (cwd, args) => {
      const r = rawGit(cwd, args);
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout;
    },
    cardBase: (repo, target, head) => cardBase(repo, target, head, rawGit),
    runReview: async (job) => { jobs.push(job); return { ok: false, stdout: '' }; },
    notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
    loadState: () => stored, saveState: (s) => { stored = s; }
  });
  await reviewer.reviewBranch({ repo: f.repo, branch: BRANCH, head: f.head, base: TARGET });
  return jobs;
}

test('pre-merge review: the reviewer is given the card\'s files only', async (t) => {
  const f = fixture(t, SCRIPT);
  const jobs = await reviewJobs(f);
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].changedFiles, ['src/Card.cs']);
  assert.equal(jobs[0].base, f.upstream);
  assert.doesNotMatch(jobs[0].diff, /Other\.png/);
});

test('the running app gives the merge reviewer the shared card range', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainServices.ts'), 'utf8');
  assert.match(src, /cardBase: \(repo, target, head\) => cardBase\(repo, target, head, approvedGit\)/);
});

test('Lime approval holds over a rebase onto newer upstream commits', (t) => {
  const f = fixture(t, SCRIPT);
  const record = limeApprovalFor({ repo: f.repo, target: TARGET, head: f.head, branch: BRANCH }, '2026-12-27T00:00:00Z');
  assert.equal(record.patchIds.length, 1, 'only the card commit is recorded, not the upstream one');
  const tip = rebaseOntoNewer(f, { 'src/Newer.cs': 'class Newer {}\n' });
  assert.equal(samePatches(f.repo, TARGET, f.head, tip), true);
  assert.equal(limeApprovalCoverage({ limeApproval: record }, f.repo, TARGET, tip), 'rebase');
  commit(f.wt, { 'src/Unseen.cs': 'class Unseen {}\n' });
  const fresh = limeApprovalNewCommits({ limeApproval: record }, f.repo, TARGET, git(f.wt, 'rev-parse', 'HEAD'));
  assert.equal(fresh?.length, 1, 'only the unseen card commit is new');
  assert.match(fresh[0], /src\/Unseen\.cs/);
});

test('approved merge onto a diverged, behind target: the approved commits are not called different', async (t) => {
  const f = fixture(t, SCRIPT);
  const record = limeApprovalFor({ repo: f.repo, target: TARGET, head: f.head, branch: BRANCH }, '2026-12-27T00:00:00Z');
  commit(f.repo, { 'src/LocalOnly.cs': 'class LocalOnly {}\n' });
  const action = { type: 'merge', repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head: f.head };
  let attempt = attemptApprovedMerge(action, record.patchIds);
  if (attempt.kind === 'tests-pending') attempt = await attempt.done;
  assert.doesNotMatch(JSON.stringify(attempt), /differs from the commits Lime approved/);
});

test('prompt text the upstream added before a rebase does not end an approval', (t) => {
  const r = renderableRepo(t, toolCodeOnly);
  git(r.repo, 'checkout', '-q', '-b', 'other', 'lime/local');
  const upstream = commitEdits(r.repo, bossPromptGrows);
  git(r.repo, 'update-ref', 'refs/remotes/origin/lime/local', upstream);
  git(r.repo, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  git(r.repo, 'config', 'branch.lime/local.remote', 'origin');
  git(r.repo, 'config', 'branch.lime/local.merge', 'refs/heads/lime/local');
  git(r.wt, 'rebase', '-q', upstream);
  assert.equal(addsNothingPastApproval(r.repo, 'lime/local', r.branch, { head: r.head }), true);
});

test('merge preflight: an AI trailer on an upstream commit is not the card\'s, one on the card\'s commit is', (t) => {
  const f = fixture(t, SCRIPT);
  const trailer = 'Co-Authored-By: Claude <noreply@anthropic.com>';
  git(f.wt, 'reset', '-q', '--hard', f.local);
  git(f.wt, 'commit', '-q', '--allow-empty', '-m', 'upstream', '-m', trailer);
  const tracked = git(f.wt, 'rev-parse', 'HEAD');
  git(f.repo, 'update-ref', UPSTREAM, tracked);
  commit(f.wt, SCRIPT);
  const trailers = () => mergePreflight({ repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, skipTests: true })
    .checks.find((c) => c.name === 'trailers');
  assert.equal(trailers()?.status, 'pass', JSON.stringify(trailers()));
  git(f.wt, 'commit', '-q', '--allow-empty', '-m', 'card', '-m', trailer);
  assert.equal(trailers()?.status, 'fail');
});

// The local target and its upstream have parted: an unpushed commit on one side, other people's work on the other. A card
// branch that holds both sides has two merge bases, so no commit on disk can be its one diff base.
const MERGE_ORDERS = [
  ['cut from the upstream, then merged the local target', (f) => { git(f.wt, 'merge', '-q', '--no-edit', TARGET); }],
  ['cut from the local target, then merged the upstream', (f, unpushed) => {
    git(f.wt, 'reset', '-q', '--hard', unpushed);
    commit(f.wt, SCRIPT);
    git(f.wt, 'merge', '-q', '--no-edit', UPSTREAM);
  }]
];

for (const [order, build] of MERGE_ORDERS) {
  test(`a card ${order}: its files and commits are its own only`, async (t) => {
    const f = fixture(t, SCRIPT);
    const unpushed = commit(f.repo, { 'Assets/Art/Local.png': 'png\\n' });
    build(f, unpushed);
    const head = git(f.wt, 'rev-parse', 'HEAD');
    const before = refsOf(f);
    assert.equal(needsVerdict({ ...f, head }), false);
    assert.deepEqual(branchChangedFiles(f.wt, BRANCH, head), ['src/Card.cs']);
    const subjects = git(f.wt, 'log', '--no-merges', '--format=%s', ...cardRevs(f.repo, TARGET, head, rawGit));
    assert.equal(subjects, 'src/Card.cs');
    const base = cardBase(f.repo, TARGET, head, rawGit);
    assert.equal(cardBase(f.repo, TARGET, head, rawGit), base, 'the same head gives the same base, so what is cached by sha holds');
    const jobs = await reviewJobs({ ...f, head });
    assert.deepEqual(jobs.map((j) => j.changedFiles), [['src/Card.cs']]);
    const trailers = mergePreflight({ repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, skipTests: true });
    assert.equal(trailers.checks.find((c) => c.name === 'trailers')?.status, 'pass');
    assert.equal(refsOf(f), before, 'no ref moved');
  });
}
