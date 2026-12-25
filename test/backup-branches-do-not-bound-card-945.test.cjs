'use strict';

require('../test-support/fixture-identity.cjs');

// Card 945: a backup branch Camp makes (rescue/..., <agent>/rescue-<sha>) never hides a card's own commits from the
// tests-step check, and a word-named card's last word is not its card number. Real git, real judge.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { judgeTestsStepHead } = loadTs('src/main/testsStepJudge.ts');
const { cardOwnsBranch } = loadTs('src/main/cardClone.ts');
const { ensureCardClone } = loadTs('src/main/cardClone.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const judgeGit = (cwd, args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); return { status: r.status ?? 1, stdout: r.stdout || '' }; };
const commit = (wt, file, text, msg) => {
  fs.mkdirSync(path.dirname(path.join(wt, file)), { recursive: true });
  fs.writeFileSync(path.join(wt, file), text);
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', msg);
  return git(wt, 'rev-parse', 'HEAD');
};
const tmpdir = (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-backup-945-')));
  t.after(() => rmTree(tmp));
  return tmp;
};

test('backup names and --branches subtraction are spelled only in backupBranches.ts', () => {
  const root = path.join(__dirname, '..', 'src', 'main');
  // agentGuard lists git's own flags when it reads an agent's push command.
  const allowed = new Set(['backupBranches.ts', 'agentGuard.ts']);
  const bypass = fs.readdirSync(root, { recursive: true }).filter((f) => f.endsWith('.ts') && !allowed.has(f)
    && /'--branches'|rescue\/\$\{|\/rescue-\$\{/.test(fs.readFileSync(path.join(root, f), 'utf8')));
  assert.deepEqual(bypass, []);
});

// The merge gate's own trees are detached and it moves only existing refs, so it has no branch name to exclude. A new
// creator of local branches fails here until it is listed, and its name goes to backupBranches.ts if it holds copies.
test('only the card clone and the agent worktree create local branches, so the merge gate has none to exclude', () => {
  const root = path.join(__dirname, '..', 'src', 'main');
  const creates = /\['branch', (?:'--force'|\w)|'switch'.*'-c'|'checkout', '-[bB]'|'worktree', 'add'(?!.*'--detach')/;
  const creators = fs.readdirSync(root, { recursive: true }).filter((f) => f.endsWith('.ts')
    && creates.test(fs.readFileSync(path.join(root, f), 'utf8')));
  assert.deepEqual(creators.sort(), ['cardClone.ts', 'git.ts']);
});

/** main, then the card branch w1/red: tests head A and one implementation commit B. */
function card(t) {
  const wt = tmpdir(t);
  git(wt, 'init', '-q', '-b', 'main');
  commit(wt, 'README.md', 'base', 'base');
  git(wt, 'checkout', '-q', '-b', 'w1/red');
  const A = commit(wt, 'test/x.test.cjs', 'a', 'tests');
  const B = commit(wt, 'src/impl.ts', 'impl', 'impl');
  return { wt, A, B, ready: { head: A, branch: 'w1/red' } };
}
/** A branch holding B and one commit of its own, so it does not contain the card's next head. */
const sibling = (wt, name, B) => {
  git(wt, 'checkout', '-q', '-b', name, B);
  commit(wt, 'other.txt', name, 'on ' + name);
  git(wt, 'checkout', '-q', 'w1/red');
};
/** A merge of the moved target and one more test commit on the card branch. */
const mergeAndTest = (wt) => {
  git(wt, 'checkout', '-q', 'main');
  commit(wt, 'target.txt', 'moved', 'target moved');
  git(wt, 'checkout', '-q', 'w1/red');
  git(wt, 'merge', '-q', '--no-ff', '-m', 'merge main', 'main');
  return commit(wt, 'test/y.test.cjs', 'y', 'more tests');
};
const judge = (f, head, own = () => false) => judgeTestsStepHead(judgeGit, f.ready, head, [f.wt], own).held;

for (const name of ['rescue/other-card/md-gt-gate-1234567', 'w2/rescue-1234567']) {
  test('a backup branch holding the implementation commits does not hold the head: ' + name, (t) => {
    const f = card(t);
    sibling(f.wt, name, f.B);
    assert.equal(judge(f, mergeAndTest(f.wt)), undefined);
  });
}

// `w2/rescue-branches` is a card branch whose card id starts with "rescue-", not a backup.
for (const name of ['w2/other-card', 'w2/rescue-branches']) {
  test("another card's branch holding the commits still bounds them: " + name, (t) => {
    const f = card(t);
    sibling(f.wt, name, f.B);
    assert.equal(judge(f, mergeAndTest(f.wt)), 'tests-only-past-head');
  });
}

// Card task-20261223023309-707: a spare branch of the same card at an older head hid every implement commit.
for (const [name, held] of [['w1/c1', undefined], ['w1/c1-merged', undefined], ['w2/c1-v2', 'tests-only-past-head'], ['w2/c1-v2-r2', 'tests-only-past-head']]) {
  test("a branch of the card does not bound its commits, one of a longer card id does: " + name, (t) => {
    const f = card(t);
    sibling(f.wt, name, f.B);
    assert.equal(judge(f, mergeAndTest(f.wt), cardOwnsBranch('c1', (id) => id === 'c1' || id === 'c1-v2')), held);
  });
}

test('a head with only test commits past the tests head is still held, backup branches or not', (t) => {
  const f = card(t);
  git(f.wt, 'reset', '-q', '--hard', f.A);
  sibling(f.wt, 'rescue/other-card/md-gt-gate-1234567', f.A);
  assert.equal(judge(f, mergeAndTest(f.wt)), 'tests-only-past-head');
});

/** A repo where the old holder's worktree is detached, as ensureCardClone finds it at a new claimer's start. */
function detached(t, cardId, folder = 'repo-Old') {
  const tmp = tmpdir(t);
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'a.txt', 'one', 'Base');
  const scratch = path.join(tmp, 'scratch');
  const oldOwn = path.join(scratch, 'old-1');
  const newOwn = path.join(scratch, 'new-1');
  fs.mkdirSync(oldOwn, { recursive: true });
  fs.mkdirSync(newOwn, { recursive: true });
  const oldDir = path.join(oldOwn, folder);
  git(repo, 'worktree', 'add', '-q', '--detach', oldDir, 'main');
  const req = { repo, cardId, base: 'main', own: newOwn, scratchRoots: [scratch], dir: path.join(newOwn, 'repo-New'), branch: 'new/' + cardId };
  return { repo, oldDir, req };
}
const rescues = (repo) => git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/rescue');
const WORD_CARD = 'wwr-vfx-r1-lightning-look';

test("another card's detached commit that only uses a word-named card's last word is not pinned as that card's", async (t) => {
  const f = detached(t, WORD_CARD);
  commit(f.oldDir, 'b.txt', 'two', 'Keep the withdrawn look');
  const got = await ensureCardClone(f.req);
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(rescues(f.repo), '');
});

test('a detached commit naming a word-named card in full is pinned', async (t) => {
  const f = detached(t, WORD_CARD);
  const sha = commit(f.oldDir, 'b.txt', 'two', 'Card ' + WORD_CARD + ': the bolt');
  const got = await ensureCardClone(f.req);
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(rescues(f.repo), 'rescue/' + WORD_CARD + '/old-1-' + sha.slice(0, 7));
});

// The folder name says whose work it is, so the card's own folder needs no message naming the card.
for (const [cardId, folder, message] of [
  ['wwr-build-saber-wasp-a', 'repo-wwr-build-saber-wasp-a', 'Rebuild Saber Wasp as concept A, the hobby-desk wasp'],
  ['task-20261222-camp-discard-clone-581', 'repo-task-20261222-camp-discard-clone-581', 'Discard the clone (card 581)'],
  ['task-20261222075626-627', 'repo-627', 'Follow-up'],
]) {
  test(`a detached head in ${cardId}'s own folder is pinned whatever its messages say`, async (t) => {
    const f = detached(t, cardId, folder);
    const sha = commit(f.oldDir, 'b.txt', 'two', message);
    const got = await ensureCardClone(f.req);
    assert.ok('cwd' in got, JSON.stringify(got));
    const name = 'rescue/' + cardId + '/old-1-' + sha.slice(0, 7);
    assert.deepEqual(got.prior, { holder: 'old-1', branch: name });
    assert.equal(git(f.repo, 'rev-parse', name), sha);
  });
}

test("the card's own folder with no unmerged commit is left alone", async (t) => {
  const f = detached(t, WORD_CARD, 'repo-' + WORD_CARD);
  const got = await ensureCardClone(f.req);
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(got.prior, undefined);
  assert.equal(rescues(f.repo), '');
});

test("a backup branch holding the card's older commits does not hide them from the pin", async (t) => {
  const f = detached(t, 'card-851');
  const older = commit(f.oldDir, 'b.txt', 'two', 'Finish card 851 work');
  git(f.repo, 'branch', 'w9/rescue-' + older.slice(0, 7), older);
  const sha = commit(f.oldDir, 'c.txt', 'three', 'Follow-up');
  const got = await ensureCardClone(f.req);
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(rescues(f.repo), 'rescue/card-851/old-1-' + sha.slice(0, 7));
});
