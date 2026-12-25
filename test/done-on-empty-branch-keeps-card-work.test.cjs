'use strict';

// Card task-20261223202426-loxwxk: two workers' branches exist for one card. One holds the unlanded work, the other sits
// on the target with nothing to land. A done never moves the card onto the empty one, and never reviews or merges it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { handleHarnessFfMerge, deriveDoneTokens } = loadTs('src/main/harnessFfMerge.ts');
const { defaultGit } = loadTs('src/main/harnessFfMergeRepo.ts');

const CARD = 'loop619';
const WORK = 'oshawott/' + CARD;
const EMPTY = 'tepig/' + CARD;
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

/** A Camp repo where ${EMPTY} sits on lime/local and ${WORK} holds one unlanded commit. */
async function floor(t, extra = () => ({})) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-branch-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  stageCampSuite(repo);
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'branch', EMPTY);
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', '-b', WORK);
  fs.writeFileSync(path.join(repo, 'fix.txt'), 'fix\n');
  git(repo, 'add', 'fix.txt');
  git(repo, 'commit', '-qm', 'fix: the thing');
  const tip = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'lime/local');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo: null }]));
  for (const [id, name] of [['tepig', 'Tepig'], ['oshawott', 'Oshawott'], ['grookey', 'Grookey']]) {
    await hive.ensureAgent({ id, name, provider: 'claude', cwd: home });
  }
  await hive.ensureAgent({ id: 'sprig', name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.stopRouter?.();
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD, title: 'Two branches', assignee: 'tepig', status: 'doing', project: 'PokeCamp', tokens: TOKENS, dependsOn: [],
    steps: [{ title: 'implement', kind: 'code' }],
    createdAt: '2026-12-12T10:00:00.000Z', branch: WORK, resolvedBranch: WORK, ...extra({ repo, tip })
  }]);
  const card = () => hive.tasks().tasks.find((x) => x.id === CARD);
  const msg = (from, branch, head) => ({
    from, to: 'boss', act: 'done', subject: CARD + ' done', cardId: CARD, body: `Branch ${branch} @ ${head}.`
  });
  return { hive, repo, base, tip, card, msg };
}

/** Drops the done in the sender's outbox and runs the real router until it settles. */
async function route(hive, msg) {
  const outbox = path.join(hive.root(), 'agents', msg.from, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  const at = path.join(outbox, 'done.json');
  fs.writeFileSync(at, JSON.stringify(msg));
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(at, old, old);
  await hive.routeSettled();
  await hive.campSuiteQueue;
  await hive.routeSettled();
}
const accepted = ({ repo, tip }) => ({ reviewPassed: { repo, worktree: '', branch: WORK, target: 'lime/local', head: tip } });
const onTarget = (repo, rev) => {
  try { git(repo, 'merge-base', '--is-ancestor', rev, 'lime/local'); return true; } catch { return false; }
};

test('a done on an empty branch keeps the accepted branch and lands its head', async (t) => {
  const f = await floor(t, accepted);
  const opened = [];
  f.hive.openReviewCard = (id, info) => { opened.push(info); return undefined; };
  await route(f.hive, f.msg('tepig', EMPTY, f.base));
  assert.equal(f.card().branch, WORK, JSON.stringify(f.card()));
  assert.ok(!opened.some((i) => i.head === f.base), 'no review opens on the empty head: ' + JSON.stringify(opened));
  assert.ok(onTarget(f.repo, f.tip), 'the accepted head lands: ' + JSON.stringify(f.card()));
});

test('a done naming a former assignee\'s branch reviews that branch, not the card field\'s empty one', async (t) => {
  const f = await floor(t, () => ({ assignee: 'grookey', branch: EMPTY }));
  const msg = f.msg('grookey', WORK, f.tip);
  const info = f.hive.reviewMergeInfo(f.card(), msg);
  assert.equal(info.branch, WORK, JSON.stringify(info));
  assert.equal(info.head, f.tip);
  await route(f.hive, msg);
  const reviews = f.hive.readLedger().filter((c) => c.kind === 'review');
  assert.deepEqual(reviews.map((c) => [c.reviewOf.branch, c.reviewOf.head]), [[WORK, f.tip]]);
});

test('a done naming the sender\'s empty branch keeps the unlanded work the card records, accepted or not', async (t) => {
  for (const fields of [{ branch: WORK, resolvedBranch: WORK }, { branch: WORK, resolvedBranch: undefined }, { branch: EMPTY, resolvedBranch: WORK }]) {
    const f = await floor(t, () => fields);
    const info = f.hive.reviewMergeInfo(f.card(), f.msg('tepig', EMPTY, f.base));
    assert.deepEqual([info.branch, info.head], [WORK, f.tip], JSON.stringify(fields));
  }
});

test('a named or accepted branch never outranks a picked branch that holds unlanded work', async (t) => {
  const f = await floor(t, ({ repo, tip }) => ({ assignee: 'grookey', ...accepted({ repo, tip }) }));
  git(f.repo, 'checkout', '-q', '-b', 'grookey/' + CARD, 'lime/local');
  fs.writeFileSync(path.join(f.repo, 'own.txt'), 'own\n');
  git(f.repo, 'add', 'own.txt');
  git(f.repo, 'commit', '-qm', 'own work');
  const own = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'checkout', '-q', 'lime/local');
  f.hive.patchTask(CARD, { branch: 'grookey/' + CARD });
  const info = f.hive.reviewMergeInfo(f.card(), f.msg('grookey', 'grookey/' + CARD, own));
  assert.deepEqual([info.branch, info.head], ['grookey/' + CARD, own]);
});

test('current work already on the target, or a close, never revives a former assignee\'s unlanded branch', async (t) => {
  for (const fields of [{ branch: EMPTY, resolvedBranch: WORK }, { branch: WORK, resolvedBranch: WORK }]) {
    for (const recorded of [true, false]) {
      // Without a recorded merge only the close holds it back; with one, a worker's done does too.
      for (const closing of recorded ? [true, false] : [true]) {
        if (!recorded && fields.branch === WORK) continue; // the card's own field then names the unlanded branch
        const f = await floor(t, () => fields);
        git(f.repo, 'checkout', '-q', EMPTY);
        fs.writeFileSync(path.join(f.repo, 'own.txt'), 'own\n');
        git(f.repo, 'add', 'own.txt');
        git(f.repo, 'commit', '-qm', 'own work');
        const own = git(f.repo, 'rev-parse', 'HEAD');
        git(f.repo, 'checkout', '-q', 'lime/local');
        git(f.repo, 'merge', '-q', '--ff-only', EMPTY);
        if (recorded) f.hive.patchTask(CARD, { merges: [{ sha: own, repo: f.repo, target: 'lime/local' }] });
        const r = handleHarnessFfMerge('tepig', f.msg('tepig', EMPTY, own), [f.card()], { repos: { Camp: f.repo } },
          [{ id: 'tepig', name: 'Tepig' }, { id: 'oshawott', name: 'Oshawott' }], closing);
        const label = JSON.stringify({ fields, recorded, closing, r });
        assert.notEqual(r && r.branch, WORK, label);
        assert.ok(!r || !r.pendingSuite, label);
        if (closing && recorded) assert.equal(r.alreadyMerged, true, label);
        assert.ok(!onTarget(f.repo, f.tip), label);
      }
    }
  }
});

test('the token measure reads the same branch the merge and review pick', async (t) => {
  const f = await floor(t);
  const measured = [];
  const spy = (cwd, args, input) => { if (args[0] === 'merge-base' && args[1] === 'lime/local') measured.push(args[2]); return defaultGit(cwd, args, input); };
  f.hive.patchTask(CARD, { project: 'PokeCamp' });
  deriveDoneTokens('tepig', f.msg('tepig', EMPTY, f.base), [f.card()], { repos: { Camp: f.repo }, git: spy },
    [{ id: 'tepig', name: 'Tepig' }, { id: 'oshawott', name: 'Oshawott' }]);
  assert.deepEqual(measured, [`refs/heads/${WORK}`]);
});
