'use strict';

// Every card names a project, so finish_card from a non-git scratch dir decides "no repo work" from the card's kind, its
// branch fields and its real branches (its project repo, ~/.claude, the vault), never from the project being empty.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
require('../test-support/fixture-identity.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { finishCard } = loadTs('src/main/workerTools.ts');
const { noRepoCard } = loadTs('src/main/noRepoCard.ts');

const CARD = 'snip-20261222-000453';
const AGENT = 'bulbasaur-test';
const BRANCH = `${AGENT}/${CARD}`;
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function tmp(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTree(dir));
  return dir;
}

function repo(t) {
  const dir = tmp(t, 'fc-repo-');
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.md'), 'a\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

/** Commits one file on the card's branch in its own worktree. */
function cardBranch(t, dir, branch = BRANCH) {
  const worktree = path.join(tmp(t, 'fc-wt-'), 'wt');
  git(dir, 'worktree', 'add', '-q', '-b', branch, worktree);
  fs.writeFileSync(path.join(worktree, 'note.md'), 'note\n');
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-q', '-m', 'note');
  return { worktree, head: git(worktree, 'rev-parse', 'HEAD') };
}

function rig(t, card, { projects = [{ name: 'Studio', repo: null }], config, extraDirs } = {}) {
  const root = tmp(t, 'fc-hive-');
  const prior = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config ?? path.join(root, 'no-claude-config');
  t.after(() => { if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prior; });
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify(projects));
  if (extraDirs) fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ agents: { [AGENT]: { name: 'Bulbasaur', extraDirs } } }));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, assignee: AGENT, status: 'doing', project: 'Studio', branch: null, ...card }] }));
  const outbox = path.join(root, 'agents', AGENT, 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agents', AGENT, 'inbox'), { recursive: true });
  const seen = [];
  const timer = setInterval(() => {
    for (const f of fs.readdirSync(outbox).filter((n) => n.includes('patch-'))) {
      const p = path.join(outbox, f);
      const payload = JSON.parse(fs.readFileSync(p, 'utf8'));
      fs.unlinkSync(p);
      seen.push(payload);
      fs.writeFileSync(path.join(outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'applied', id: payload.body.id, card: payload.body }));
    }
  }, 5);
  t.after(() => clearInterval(timer));
  const ctx = { hiveRoot: root, agentId: AGENT, cwd: tmp(t, 'fc-scratch-') };
  const done = () => {
    const f = fs.readdirSync(outbox).find((n) => n.includes('done-'));
    return f && JSON.parse(fs.readFileSync(path.join(outbox, f), 'utf8'));
  };
  return { done, seen, finish: (args = {}) => finishCard({ cardId: CARD, brief: 'b', summary: 's', ...args }, ctx, fast) };
}

async function assertRefused(r, pattern, args) {
  const res = await r.finish(args);
  assert.equal(res.isError, true, res.content[0].text);
  assert.match(res.content[0].text, pattern);
  assert.equal(r.seen.length, 0);
  assert.equal(r.done(), undefined);
}

for (const kind of ['research', 'writing', 'image-making']) {
  test(`a Studio ${kind} card with no branch finishes from a scratch dir`, async (t) => {
    const r = rig(t, { kind });
    const res = await r.finish();
    assert.ok(!res.isError, res.content[0].text);
    assert.equal(r.seen[0].body.result, 's');
    assert.equal(r.done().noRepo, true);
  });
}

test('a research card of a project that has a repo finishes when it has no branch there', async (t) => {
  const r = rig(t, { kind: 'research', project: 'Game' }, { projects: [{ name: 'Game', repo: repo(t), base: 'main' }] });
  const res = await r.finish();
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.done().noRepo, true);
});

test('a code card whose worker is in the wrong directory is refused', async (t) => {
  await assertRefused(rig(t, { kind: 'code' }), /not a git worktree/);
  const game = [{ name: 'Game', repo: repo(t), base: 'main' }];
  await assertRefused(rig(t, { kind: 'code', project: 'Game' }, { projects: game }), /not a git worktree/);
});

test('a code card with its branch checked out elsewhere takes the merge path, never closed unmerged', async (t) => {
  const game = repo(t);
  const { head } = cardBranch(t, game);
  const r = rig(t, { kind: 'code', project: 'Game' }, { projects: [{ name: 'Game', repo: game, base: 'main' }] });
  const res = await r.finish();
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.done().noRepo, undefined);
  assert.ok(res.content[0].text.includes(head.slice(0, 7)), res.content[0].text);
});

test('a card with a project and no kind is refused', async (t) => {
  await assertRefused(rig(t, {}), /not a git worktree/);
});

test('a research card that names repo work is refused', async (t) => {
  for (const card of [{ branch: 'x/y' }, { resolvedBranch: 'x/y' }, { testsReady: { branch: 'x/y', worktree: '/nonexistent' } }]) {
    await assertRefused(rig(t, { kind: 'research', ...card }), /./);
  }
});

test('a research card whose project has no projects.json entry is refused', async (t) => {
  await assertRefused(rig(t, { kind: 'research', project: 'Nowhere' }), /was not looked up/);
});

test('paths on a card with no git worktree are refused, not dropped', async (t) => {
  await assertRefused(rig(t, { kind: 'writing' }), /paths names files to commit/, { paths: ['note.md'] });
});

test('a writing card with unmerged commits in ~/.claude goes to the Boss to merge, never closed as no repo work', async (t) => {
  const config = repo(t);
  const { head } = cardBranch(t, config);
  const r = rig(t, { kind: 'writing' }, { config });
  const res = await r.finish();
  assert.ok(!res.isError, res.content[0].text);
  const done = r.done();
  assert.equal(done.noRepo, undefined);
  for (const part of [BRANCH, head, config]) assert.ok(done.needsBossDecision.q.includes(part), `${part} in ${done.needsBossDecision.q}`);
});

test('a writing card with unmerged commits in the vault goes to the Boss to merge', async (t) => {
  const vault = repo(t);
  cardBranch(t, vault);
  // The real hive lists no vault repo in projects.json: it is reached through the folders the registry gives the agent.
  const r = rig(t, { kind: 'writing' }, { extraDirs: [vault, path.join(vault, 'missing')] });
  const res = await r.finish();
  assert.ok(!res.isError, res.content[0].text);
  assert.ok(r.done().needsBossDecision.q.includes(vault));
});

test('a writing card with uncommitted files on its ~/.claude branch is refused', async (t) => {
  const config = repo(t);
  const { worktree } = cardBranch(t, config);
  fs.writeFileSync(path.join(worktree, 'left.md'), 'x\n');
  await assertRefused(rig(t, { kind: 'writing' }, { config }), /left\.md/);
});

test('a writing card whose ~/.claude branch has landed closes as no repo work', async (t) => {
  const config = repo(t);
  cardBranch(t, config);
  git(config, 'merge', '-q', '--ff-only', BRANCH);
  const r = rig(t, { kind: 'writing' }, { config });
  const res = await r.finish();
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.done().noRepo, true);
});

test('a writing card with a branch in its own project repo takes the ordinary merge path', async (t) => {
  const game = repo(t);
  const { head } = cardBranch(t, game);
  const r = rig(t, { kind: 'writing', project: 'Game' }, { projects: [{ name: 'Game', repo: game, base: 'main' }] });
  const res = await r.finish();
  assert.ok(!res.isError, res.content[0].text);
  const done = r.done();
  assert.equal(done.noRepo, undefined);
  assert.equal(done.needsBossDecision, undefined);
  assert.ok(JSON.stringify(done).includes(head.slice(0, 7)));
});

test('a repo named by both projects.json and an agent folder is counted once', async (t) => {
  const vault = repo(t);
  cardBranch(t, vault);
  fs.mkdirSync(path.join(vault, 'Game Design'));
  const r = rig(t, { kind: 'writing' }, { projects: [{ name: 'Studio', repo: null }, { name: 'Vault', repo: vault, base: 'main' }], extraDirs: [path.join(vault, 'Game Design')] });
  const res = await r.finish();
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.done().needsBossDecision.q.split(BRANCH).length, 2, r.done().needsBossDecision.q);
});

/** Commits one file on the card's branch checked out in the repo's own folder, not a linked worktree. */
function cardBranchInPlace(dir) {
  git(dir, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(dir, 'note.md'), 'note\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'note');
}

test('a card branch checked out in a repo with no named base is not compared with itself', async (t) => {
  for (const how of ['extraDirs', 'projects.json']) {
    const vault = repo(t);
    cardBranchInPlace(vault);
    const opts = how === 'extraDirs' ? { extraDirs: [vault] } : { projects: [{ name: 'Studio', repo: null }, { name: 'Vault', repo: vault }] };
    const r = rig(t, { kind: 'writing' }, opts);
    const res = await r.finish();
    assert.ok(!res.isError, res.content[0].text);
    assert.equal(r.done().noRepo, undefined, how);
    assert.match(r.done().needsBossDecision.q, /\(into main\)/, how);
  }
});

test('with no usual trunk, a card branch in the main checkout or beside a bare repo counts as unmerged', async (t) => {
  const inPlace = repo(t);
  git(inPlace, 'branch', '-m', 'trunk');
  cardBranchInPlace(inPlace);
  const source = repo(t);
  git(source, 'branch', '-m', 'trunk');
  const bare = path.join(tmp(t, 'fc-bare-'), 'bare.git');
  git(source, 'clone', '-q', '--bare', source, bare);
  for (const dir of [inPlace, cardBranch(t, bare).worktree]) {
    const r = rig(t, { kind: 'writing' }, { extraDirs: [dir] });
    const res = await r.finish();
    assert.ok(!res.isError, res.content[0].text);
    assert.equal(r.done().noRepo, undefined, dir);
    assert.ok(r.done().needsBossDecision.q.includes(BRANCH));
  }
});

test('with no usual trunk, a branch landed on the one the main checkout is on holds no work', async (t) => {
  const vault = repo(t);
  git(vault, 'branch', '-m', 'trunk');
  cardBranch(t, vault);
  git(vault, 'merge', '-q', '--ff-only', BRANCH);
  const r = rig(t, { kind: 'writing' }, { extraDirs: [vault] });
  const res = await r.finish();
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.done().noRepo, true);
});

test('a code or kindless card with its branch in another projects.json repo is refused, not handed to the Boss', async (t) => {
  for (const card of [{ kind: 'code' }, {}]) {
    const game = repo(t);
    cardBranch(t, game);
    const r = rig(t, card, { projects: [{ name: 'Studio', repo: null }, { name: 'Game', repo: game, base: 'main' }] });
    await assertRefused(r, /project Game/);
  }
});

test('claudeChange cannot ride on a done that hands the Boss unmerged commits', async (t) => {
  const config = repo(t);
  cardBranch(t, config);
  const claudeChange = { dir: tmp(t, 'fc-clone-'), base: 'a'.repeat(40), paths: ['a.md'] };
  await assertRefused(rig(t, { kind: 'writing' }, { config }), /claudeChange cannot go with unmerged commits/, { claudeChange });
});

test('claudeChange on a code card with no project repo is accepted', async (t) => {
  const claudeChange = { dir: tmp(t, 'fc-clone-'), base: 'a'.repeat(40), paths: ['rules/a.md'] };
  const r = rig(t, { kind: 'code' });
  const res = await r.finish({ claudeChange });
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.done().noRepo, true);
  assert.deepEqual(r.done().claudeChange, claudeChange);
});

test('claudeChange from the wrong folder of a repo project is refused', async (t) => {
  const claudeChange = { dir: tmp(t, 'fc-clone-'), base: 'a'.repeat(40), paths: ['rules/a.md'] };
  const projects = [{ name: 'Game', repo: repo(t), base: 'main' }];
  await assertRefused(rig(t, { kind: 'code', project: 'Game' }, { projects }), /not a git worktree/, { claudeChange });
});

test('another card\'s branch in ~/.claude does not count as this card\'s work', async (t) => {
  const config = repo(t);
  cardBranch(t, config, `${AGENT}/snip-20261222-999999`);
  const r = rig(t, { kind: 'writing' }, { config });
  const res = await r.finish();
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.done().noRepo, true);
});

test('noRepoCard reads the kind of every step, not the project', () => {
  const yes = [
    { project: 'Studio', kind: 'research' },
    { project: 'Studio', kind: 'image-making', branch: null },
    { kind: 'research' },
    {},
  ];
  const no = [
    undefined,
    { project: 'Studio' },
    { project: 'Studio', kind: 'code' },
    { project: 'Studio', kind: 'coverage' },
    { kind: 'code' },
    { project: 'Studio', kind: 'research', tests: true },
    { project: 'Studio', kind: 'research', steps: [{ title: 'look', kind: 'research' }, { title: 'wire', kind: 'code' }] },
    { project: 'Studio', kind: 'research', branch: 'a/b' },
    { project: 'Studio', kind: 'research', resolvedBranch: 'a/b' },
    { project: 'Studio', kind: 'research', testsReady: { head: 'abc' } },
  ];
  for (const c of yes) assert.equal(noRepoCard(c), true, JSON.stringify(c));
  for (const c of no) assert.equal(noRepoCard(c), false, JSON.stringify(c));
});
