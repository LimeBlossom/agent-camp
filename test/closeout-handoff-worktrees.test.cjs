'use strict';

// camp-closeout-handoff-worktrees: a tests-first handoff branch is copied onto the
// implementer's branch and never merged itself. Once its commits are content-contained in
// the merge target (same patch ids), its worktree counts as landed: the card's close
// removes it, and the scratch janitor treats it as on the remote, not as unpushed work.
// Uncommitted work and commits that did not land still keep it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { patchCard } = loadTs('src/main/campTools.ts');
const { integratedInto } = loadTs('src/main/git.ts');
const { scanLeftovers } = loadTs('src/main/leftovers.ts');
const { realReclaimDeps, runReclaim } = loadTs('src/main/scratchReclaim.ts');

const DAY = 86_400_000;

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=master', '-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function commit(cwd, rel, value) {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), value ?? `${rel}\n`);
  git(cwd, 'add', '--', rel);
  git(cwd, 'commit', '-qm', rel);
  return git(cwd, 'rev-parse', 'HEAD');
}
const runner = (cwd) => (args) => {
  try { return Promise.resolve(execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'ignore'] }).toString()); }
  catch { return Promise.resolve(null); }
};
const deps = (now) => ({ git: (cwd, args) => runner(cwd)(args), sizeOf: () => Promise.resolve(1_000_000), now: () => now });

/** The tests commit on the handoff branch, copied onto the implementer's branch (under a
 *  new hash, after an implementation commit) and then edited there, so neither ancestry,
 *  nor tree equality, nor a no-op merge proves it landed: only its patch id does. */
function handoffLanded(repo, testsWt, implWt) {
  const tests = commit(testsWt, 'test/feature.test.cjs', 'red\n');
  commit(implWt, 'src/feature.ts', 'impl\n');
  git(implWt, 'cherry-pick', tests);
  commit(implWt, 'test/feature.test.cjs', 'red\nplus one more case\n');
  return tests;
}

// ── integratedInto ────────────────────────────────────────────────────────────

test('integratedInto counts commits whose patch ids are all in base as integrated', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-int-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'r');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  commit(repo, 'base.txt');
  const testsWt = path.join(root, 'tests');
  const implWt = path.join(root, 'impl');
  git(repo, 'worktree', 'add', '-q', '-b', 'tests', testsWt, 'master');
  git(repo, 'worktree', 'add', '-q', '-b', 'impl', implWt, 'master');
  handoffLanded(repo, testsWt, implWt);
  git(repo, 'merge', '-q', '--ff-only', 'impl');

  const landed = await integratedInto(runner(testsWt), 'master');
  assert.equal(landed.ok, true, landed.detail);

  commit(testsWt, 'test/extra.test.cjs');
  const extra = await integratedInto(runner(testsWt), 'master');
  assert.equal(extra.ok, false, 'a commit the target lacks is not integrated');
});

// ── scratch janitor ───────────────────────────────────────────────────────────

const AGENT = 'fuecoco-abc123';

function janitorFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-janitor-'));
  t.after(() => rmTree(root));
  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'Game');
  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(path.join(scratch, AGENT), { recursive: true });
  git(root, 'init', '-q', '--bare', '-b', 'master', remote);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  commit(repo, 'base.txt');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'master');
  git(repo, 'remote', 'set-head', 'origin', 'master');
  git(repo, 'checkout', '-q', '-b', 'lime-side');
  const testsWt = path.join(scratch, AGENT, 'tests');
  const implWt = path.join(root, 'impl');
  git(repo, 'worktree', 'add', '-q', '-b', 'fuecoco/card', testsWt, 'master');
  git(repo, 'worktree', 'add', '-q', '-b', 'bulbasaur/card', implWt, 'master');
  handoffLanded(repo, testsWt, implWt);
  git(repo, 'checkout', '-q', 'master');
  git(repo, 'merge', '-q', '--ff-only', 'bulbasaur/card');
  git(repo, 'push', '-q', 'origin', 'master');
  git(repo, 'checkout', '-q', 'lime-side');
  return { repo, scratch, testsWt };
}

const reclaimOpts = (scratch, now) => ({ scratchRoot: scratch, hiveRoot: path.join(scratch, 'no-hive'), agents: [], tasks: [], cited: [], dryRun: false, nowMs: now, log: () => {} });

test('the janitor treats a handoff worktree whose commits landed by patch id as on the remote and removes it', async (t) => {
  const f = janitorFixture(t);
  const now = Date.now() + 3 * DAY;
  const list = await scanLeftovers([f.repo], [], {}, deps(now));
  const l = list.find((x) => x.path === f.testsWt);
  assert.ok(l, JSON.stringify(list.map((x) => x.path)));
  assert.equal(l.pushed, true, 'landed through the implementer branch, not unpushed');
  assert.equal(l.unpushed, 0);

  const r = await runReclaim(list, reclaimOpts(f.scratch, now), { leftover: deps(now), findHit: async () => 'none', remove: async () => null, removeWorktree: realReclaimDeps.removeWorktree });
  assert.deepEqual(r.kept, [], JSON.stringify(r.kept));
  assert.deepEqual(r.removed.map((x) => x.path), [f.testsWt], JSON.stringify(r));
  assert.equal(fs.existsSync(f.testsWt), false);
  assert.ok(git(f.repo, 'rev-parse', '--verify', '-q', 'refs/heads/fuecoco/card'), 'branch ref kept');
});

test('the janitor still keeps a handoff worktree with a commit that did not land, or with uncommitted work', async (t) => {
  const f = janitorFixture(t);
  commit(f.testsWt, 'test/later.test.cjs');
  const g = janitorFixture(t);
  fs.writeFileSync(path.join(g.testsWt, 'wip.txt'), 'wip\n');
  const now = Date.now() + 3 * DAY;

  for (const fx of [f, g]) {
    const list = await scanLeftovers([fx.repo], [], {}, deps(now));
    const r = await runReclaim(list, reclaimOpts(fx.scratch, now), { leftover: deps(now), findHit: async () => 'none', remove: async () => null, removeWorktree: realReclaimDeps.removeWorktree });
    assert.deepEqual(r.removed, [], JSON.stringify(r.removed));
    assert.ok(fs.existsSync(fx.testsWt));
  }
});

// ── close-time closeout ───────────────────────────────────────────────────────

const CARD = 'camp-handoff-closeout';
const TESTS_BRANCH = `fuecoco/${CARD}`;
const IMPL_BRANCH = `bulbasaur/${CARD}`;

async function floor(t, { otherCard = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-close-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  const scratch = path.join(root, 'scratch');
  const testsWt = path.join(scratch, 'fuecoco', 'MD-fuecoco');
  const implWt = path.join(scratch, 'bulbasaur', 'MD-bulbasaur');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.dirname(testsWt), { recursive: true });
  fs.mkdirSync(path.dirname(implWt), { recursive: true });

  git(repo, 'init', '-q', '-b', 'lime/local');
  commit(repo, 'base.txt');
  git(repo, 'worktree', 'add', '-q', '-b', TESTS_BRANCH, testsWt, 'lime/local');
  git(repo, 'worktree', 'add', '-q', '-b', IMPL_BRANCH, implWt, 'lime/local');
  const testsHead = handoffLanded(repo, testsWt, implWt);
  const tip = git(implWt, 'rev-parse', 'HEAD');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'fuecoco', name: 'Fuecoco', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.setApprovedMergeDeps({ scratchRoot: scratch, cleanup: () => true });
  hive.writeTasks([{
    id: CARD,
    title: 'Handoff closeout',
    assignee: 'bulbasaur',
    status: 'blocked',
    project: 'PokeCamp',
    dependsOn: [],
    createdAt: '2026-11-30T01:00:00.000Z',
    testsReady: { branch: TESTS_BRANCH, worktree: testsWt, head: testsHead, then: 'handoff', uncovered: [], declaredAt: '2026-11-30T01:00:00.000Z' },
    brief: `Branch ${IMPL_BRANCH} @ ${tip} (worktree ${implWt}).`,
    notes: 'bulbasaur: done sent; awaiting boss merge'
  }, ...(otherCard ? [{
    id: 'camp-other-open', title: 'Other', assignee: 'fuecoco', status: 'todo', project: 'PokeCamp',
    dependsOn: [], createdAt: '2026-11-30T01:00:00.000Z', brief: `Work in ${testsWt}.`
  }] : [])]);

  const close = () => {
    git(repo, 'merge', '-q', '--ff-only', IMPL_BRANCH);
    const res = patchCard({
      hiveRoot: path.join(home, 'hive'), id: CARD, status: 'done', result: 'Merged.',
      tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' },
      outboxDir: path.join(home, 'hive', 'agents', 'god', 'outbox')
    });
    assert.equal(res.ok, true, res.error);
    hive.routeOnce();
  };
  const rows = (kind) => hive.logTail(500).filter((r) => r.kind === kind && r.id === CARD);
  return { repo, testsWt, implWt, hive, close, rows };
}

test('closing a merged card also removes its tests-handoff worktree whose commits landed by patch id', async (t) => {
  const f = await floor(t);
  f.close();

  assert.equal(fs.existsSync(f.implWt), false, 'the merged branch worktree goes as before');
  const rows = f.rows('handoff-closeout');
  assert.equal(rows.length, 1, JSON.stringify(f.hive.logTail(50)));
  assert.equal(rows[0].worktree, f.testsWt);
  assert.equal(rows[0].removed, true, rows[0].reason);
  assert.equal(fs.existsSync(f.testsWt), false);
  assert.ok(git(f.repo, 'rev-parse', '--verify', '-q', `refs/heads/${TESTS_BRANCH}`), 'branch ref kept');
  assert.deepEqual(f.hive.inbox('fuecoco').filter((m) => m.from === 'harness').map((m) => m.subject), [], 'logged only');
});

test('closing keeps a tests-handoff worktree with uncommitted work', async (t) => {
  const f = await floor(t);
  fs.writeFileSync(path.join(f.testsWt, 'wip.txt'), 'wip\n');
  f.close();

  const rows = f.rows('handoff-closeout');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].removed, false);
  assert.match(rows[0].reason, /uncommitted or untracked/);
  assert.ok(fs.existsSync(path.join(f.testsWt, 'wip.txt')));
});

test('closing keeps a tests-handoff worktree whose branch has a commit the target lacks', async (t) => {
  const f = await floor(t);
  commit(f.testsWt, 'test/not-copied.test.cjs');
  f.close();

  const rows = f.rows('handoff-closeout');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].removed, false);
  assert.match(rows[0].reason, /not (merged|landed|contained)/);
  assert.ok(fs.existsSync(f.testsWt));
});

test('closing keeps a tests-handoff worktree another open card references', async (t) => {
  const f = await floor(t, { otherCard: true });
  f.close();

  const rows = f.rows('handoff-closeout');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].removed, false);
  assert.match(rows[0].reason, /camp-other-open/);
  assert.ok(fs.existsSync(f.testsWt));
});
