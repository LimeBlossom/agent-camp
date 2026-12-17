'use strict';

// Card 1890: a PokeCamp close merges the card's own branch, never a branch or hash read out of
// report prose. A close whose branch cannot be resolved, or whose merge is skipped or declined,
// answers ok:false and leaves the card open.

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
const { patchCard } = loadTs('src/main/campTools.ts');

// The harness rebases a diverged branch in this process; a rebase commits with the environment's identity.
Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });

const CARD = 'camp-close-source';
const OWN = `bulbasaur/${CARD}`;
const OLD = 'bulbasaur/camp-close-source-old';
const TESTS_LINE = '# tests 3\n# pass 3\n# fail 0';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

function git(repo, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args],
    { encoding: 'utf8' }
  ).trim();
}

// A worker branch lives in its own linked worktree, as a worker's does; a diverged close rebases there.
function commitOn(repo, wt, branch, file) {
  git(repo, 'worktree', 'add', '-q', '-b', branch, wt, 'lime/local');
  fs.writeFileSync(path.join(wt, file), `${file}\n`);
  git(wt, 'add', file);
  git(wt, 'commit', '-qm', `work ${file}`);
  return git(wt, 'rev-parse', 'HEAD');
}

/** A PokeCamp floor: lime/local with the camp suite staged, worker branches as given by `branches`. */
async function floor(t, { card, brief, branches }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-close-source-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  git(repo, 'init', '-q', '-b', 'lime/local');
  stageCampSuite(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');

  const tips = {};
  for (const [name, file] of branches) tips[name] = commitOn(repo, path.join(root, name.replace(/\//g, '-')), name, file);
  const target = git(repo, 'rev-parse', 'lime/local');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.setApprovedMergeDeps({ scratchRoot: root, cleanup: () => true });
  hive.writeTasks([{
    id: CARD,
    title: 'Close source',
    assignee: 'bulbasaur',
    status: 'blocked',
    project: 'PokeCamp',
    tokens: TOKENS,
    dependsOn: [],
    createdAt: '2026-12-05T13:00:00.000Z',
    brief: `${brief}\n${TESTS_LINE}`,
    notes: 'bulbasaur: done sent; awaiting boss merge',
    ...card
  }]);

  // The close as the Boss's patch_card tool sees it: the harness routes the edit and writes its receipt.
  const close = async () => {
    const sent = patchCard({
      hiveRoot: path.join(home, 'hive'),
      id: CARD,
      status: 'done',
      tokens: TOKENS,
      outboxDir: path.join(home, 'hive', 'agents', 'god', 'outbox')
    });
    assert.equal(sent.ok, true, sent.error);
    await hive.routeSettled();
    const receiptPath = path.join(home, 'hive', 'agents', 'god', 'outbox', '.receipts', `${sent.patchPayload.receiptId}.json`);
    return JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  };
  const cardNow = () => hive.readLedger().find((c) => c.id === CARD);
  const rows = (kind) => hive.logTail(500).filter((r) => r.kind === kind && r.id === CARD);
  return { repo, home, tips, target, hive, close, cardNow, rows };
}

// 1879 shape: the card names no branch, and the brief's prose names the target's own tip.
test('a close never takes the target branch from a hash in the report prose', async (t) => {
  const f = await floor(t, {
    card: {},
    brief: 'Rebased onto lime/local for the review.',
    branches: [[OWN, 'own.txt']]
  });
  const tip = f.tips[OWN];
  const before = git(f.repo, 'rev-parse', 'lime/local');
  assert.notEqual(before, tip);

  const res = await f.close();
  assert.equal(res.outcome, 'applied', JSON.stringify(res));
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();

  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), tip, 'the worker branch is merged');
  assert.equal(f.rows('auto-merge-skip').some((r) => r.branch === 'lime/local'), false, 'no skip names the target');
});

// 1881 shape: the card has no branch and nothing in the report names one, so nothing can merge.
test('a close whose branch cannot be resolved answers ok:false and leaves the card open', async (t) => {
  const f = await floor(t, {
    card: { branch: null, worktree: null },
    brief: 'Orphan reap, no branch named here.',
    branches: [['squirtle/some-other-card', 'other.txt']]
  });
  const before = git(f.repo, 'rev-parse', 'lime/local');

  const res = await f.close();

  assert.equal(res.outcome, 'refused', JSON.stringify(res));
  assert.match(res.reason, /branch/i);
  assert.equal(f.cardNow().status, 'blocked', 'the card stays open');
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), before, 'nothing merged');
});

// 1874 shape: the report names an earlier, already integrated branch; the card's own branch wins.
test('a close merges the card branch even when the report names an integrated branch', async (t) => {
  const f = await floor(t, {
    card: { branch: OWN },
    brief: `Earlier round on ${OLD}.`,
    branches: [[OLD, 'old.txt'], [OWN, 'own.txt']]
  });
  git(f.repo, 'merge', '-q', '--ff-only', OLD);

  const res = await f.close();
  assert.equal(res.outcome, 'applied', JSON.stringify(res));
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();

  // The card branch was cut before OLD landed, so the harness rebases it: check its file, not its sha.
  assert.equal(git(f.repo, 'show', 'lime/local:own.txt'), 'own.txt', 'the card branch is merged');
  const skips = f.rows('auto-merge-skip');
  assert.ok(skips.every((r) => r.branch !== OLD), JSON.stringify(skips));
});

// A typed branch that is the target itself is refused, not skipped as already integrated.
test('a close whose card branch is the target branch answers ok:false and leaves the card open', async (t) => {
  const f = await floor(t, {
    card: { branch: 'lime/local' },
    brief: 'Report names the target tip.',
    branches: [[OWN, 'own.txt']]
  });
  const tipOfTarget = git(f.repo, 'rev-parse', 'lime/local');

  const res = await f.close();

  assert.equal(res.outcome, 'refused', JSON.stringify(res));
  assert.equal(f.cardNow().status, 'blocked', 'the card stays open');
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), tipOfTarget);
});

// Card 1902: a worker's done that names another real branch in its prose does not change what a close merges.
// The non-closing done must not record that prose branch as the card's resolvedBranch.
test('a done whose prose names another real branch does not change what the close merges', async (t) => {
  const OTHER = 'squirtle/other-card';
  const f = await floor(t, {
    card: { steps: [{ title: 'implement', kind: 'code' }] },
    brief: 'Tests first, then the fix.',
    branches: [[OWN, 'own.txt'], [OTHER, 'other.txt']]
  });
  const outbox = path.join(f.home, 'hive', 'agents', 'bulbasaur', 'outbox');
  fs.writeFileSync(path.join(outbox, 'done.json'), JSON.stringify({
    act: 'done', to: 'boss', subject: `${CARD} done`, body: `Branch ${OTHER} is ready.\n${TESTS_LINE}`
  }));
  await f.hive.routeSettled();
  // A Camp done waits on its queued suite; once that ran, the done is routed (it left the outbox for .sent).
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();
  assert.ok(fs.readdirSync(path.join(outbox, '.sent')).some((f) => f.includes('done')), 'the done was routed');
  // The typed guard kept the prose branch off the card: resolvedBranch is absent, not merely different.
  assert.equal(f.cardNow().resolvedBranch, undefined, 'the prose branch is not recorded on the card');

  const res = await f.close();
  assert.equal(res.outcome, 'applied', JSON.stringify(res));
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();
  assert.equal(git(f.repo, 'show', 'lime/local:own.txt'), 'own.txt', 'the conventional worker branch is merged');
});

// Card 1908 deleted the prose branch parsers: a done never merges a branch its prose names (review 991846467, card 1910).
test('a done whose prose names a real branch does not merge that branch', async (t) => {
  const OTHER = 'squirtle/other-card';
  const f = await floor(t, {
    card: { steps: [{ title: 'implement', kind: 'code' }] },
    brief: 'Tests first, then the fix.',
    branches: [[OWN, 'own.txt'], [OTHER, 'other.txt']]
  });
  const outbox = path.join(f.home, 'hive', 'agents', 'bulbasaur', 'outbox');
  fs.writeFileSync(path.join(outbox, 'done.json'), JSON.stringify({
    act: 'done', to: 'boss', subject: `${CARD} done`, body: `Branch ${OTHER} is ready.\n${TESTS_LINE}`
  }));
  await f.hive.routeSettled();
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();
  // The done was processed, not refused: the Camp merged the card's own conventional branch, and nothing else.
  assert.ok(f.rows('auto-merge').some((r) => r.branch === OWN), 'the done was processed and merged its own branch');
  assert.equal(f.cardNow().resolvedBranch, undefined, 'the prose branch is not recorded on the card');
  assert.throws(() => git(f.repo, 'cat-file', '-e', 'lime/local:other.txt'), 'the prose branch is not merged');
});

// Card 1902 control: the same done naming a branch in a typed card field does record it, so the guard above is what kept the prose out.
test('a done whose card declares its branch in a typed field records it as resolvedBranch', async (t) => {
  const OTHER = 'squirtle/other-card';
  const f = await floor(t, {
    card: { branch: OTHER, steps: [{ title: 'implement', kind: 'code' }] },
    brief: 'Tests first, then the fix.',
    branches: [[OTHER, 'other.txt']]
  });
  const outbox = path.join(f.home, 'hive', 'agents', 'bulbasaur', 'outbox');
  fs.writeFileSync(path.join(outbox, 'done.json'), JSON.stringify({
    act: 'done', to: 'boss', subject: `${CARD} done`, body: `Branch ${OTHER} is ready.\n${TESTS_LINE}`
  }));
  await f.hive.routeSettled();
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();
  assert.equal(f.cardNow().resolvedBranch, OTHER, 'the typed branch is recorded on the card');
});

// Card 1910 item 2: a card on the conventional <worker>/<card id> branch, with no typed branch, is still merged by the close.
test('a close with no typed branch merges the conventional worker branch', async (t) => {
  const f = await floor(t, { card: { branch: undefined, worktree: undefined, steps: [{ title: 'implement', kind: 'code' }] }, brief: 'Tests first, then the fix.', branches: [[OWN, 'own.txt']] });
  const outbox = path.join(f.home, 'hive', 'agents', 'bulbasaur', 'outbox');
  fs.writeFileSync(path.join(outbox, 'done.json'), JSON.stringify({
    act: 'done', to: 'boss', subject: `${CARD} done`, body: `Done, no branch named.\n${TESTS_LINE}`
  }));
  await f.hive.routeSettled();
  assert.equal(f.cardNow().resolvedBranch, undefined, 'no typed branch, so nothing is recorded');

  const res = await f.close();
  assert.equal(res.outcome, 'applied', JSON.stringify(res));
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();
  assert.equal(git(f.repo, 'show', 'lime/local:own.txt'), 'own.txt', 'the conventional worker branch is merged');
});

// Card 1902, item 5: a close whose merge is refused after its queued suite ran leaves the card open and says why.
test('a queued close refused after the suite ran reopens the card to blocked with a note', async (t) => {
  const f = await floor(t, { card: {}, brief: 'Tests first, then the fix.', branches: [[OWN, 'own.txt']] });
  const before = git(f.repo, 'rev-parse', 'lime/local');
  const tip = f.tips[OWN];

  const res = await f.close();
  assert.equal(res.outcome, 'applied', JSON.stringify(res));
  // The card now names a tests-first head that is the branch tip: the handoff awaits Boss review, so the queued merge is refused.
  f.hive.writeTasks(f.hive.readLedger().map((c) => (c.id === CARD ? { ...c, testsReady: { branch: OWN, head: tip } } : c)));
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();

  assert.ok(!f.cardNow().review, 'card 858: no bare Boss-review wait is left on the card');
  assert.match(f.cardNow().notes, /review wait \(close-(refused|declined)\) back to you/, 'card 858: routed back to the worker');
  assert.match(f.cardNow().notes, /queued close merge refused/);
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), before, 'nothing merged');
});
