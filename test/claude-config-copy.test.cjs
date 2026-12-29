'use strict';

// A card fenced to ~/.claude: its worker edits a private copy, and the live repo's .git is read-only in the jail.
// The copy a session starts on is decided by who made the last one and by the state of the card's claudeChange.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { liveJailSkip } = require('../test-support/jail-test-env.cjs');
const { configFloor, git, put, read, ID, AGENT, OTHER, RULE, HOOK } = require('../test-support/claude-config-floor.cjs');

const { jailPlan, jailArgv, JAIL_BWRAP, PROVIDER_NET_HOSTS } = loadTs('src/main/agentJail.ts');
const { agentGitDirs, gitDirsOf } = loadTs('src/main/gitDirs.ts');
const PROVIDERS = Object.keys(PROVIDER_NET_HOSTS);

const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const gitDirOf = (cwd) => fs.realpathSync(git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));

function plan(c, cwd, provider = 'claude', over = {}) {
  const p = jailPlan({
    provider, agentId: AGENT, home: c.r.home, agentDir: path.join(c.hiveRoot, 'agents', AGENT), hiveRoot: c.hiveRoot,
    scratchRoot: c.f.scratch, cwd, extraWritable: [], runtimeDirs: [path.dirname(process.execPath)], mainTrees: [], ...over
  });
  assert.ok(p.ok, p.error);
  return p.plan;
}

/** No writable path is the live .git, holds it, or sits in it. */
function noLiveGit(c, p, what) {
  const live = path.join(c.r.live, '.git');
  const open = [...p.writable, ...(p.gitOver ?? [])].map((w) => { try { return fs.realpathSync(w); } catch { return w; } });
  assert.deepEqual(open.filter((w) => inside(w, live) || inside(live, w)), [], what);
}

test('claude-config card: the live .git is read-only in the jail for every provider', async (t) => {
  const c = await configFloor(t);
  const { cwd } = await c.start();
  assert.ok(inside(fs.realpathSync(cwd), fs.realpathSync(c.scratch())), 'the session starts in its own scratch folder');
  assert.equal(read(cwd, RULE), 'v1\n', 'the copy holds the live files');
  assert.ok(inside(gitDirOf(cwd), fs.realpathSync(cwd)), 'the copy has a git dir of its own');
  assert.ok(PROVIDERS.length >= 3);
  for (const provider of PROVIDERS) {
    const p = plan(c, cwd, provider);
    noLiveGit(c, p, provider);
    assert.ok(p.writable.some((w) => inside(fs.realpathSync(cwd), w)), `${provider}: the copy is writable`);
  }
  // The copy shares no file with the live repo, so a write in it cannot reach a live object.
  const objects = path.join(gitDirOf(cwd), 'objects');
  const files = fs.readdirSync(objects, { recursive: true }).map((x) => path.join(objects, x)).filter((x) => fs.statSync(x).isFile());
  assert.ok(files.length);
  for (const file of files) assert.equal(fs.statSync(file).nlink, 1, file);
});

test('claude-config card: a real jail cannot write the live hooks or refs', { skip: liveJailSkip() }, async (t) => {
  const c = await configFloor(t);
  const { cwd } = await c.start();
  const targets = ['.git/hooks/pre-commit', '.git/refs/heads/evil'].map((x) => path.join(c.r.live, x)).concat(path.join(cwd, RULE));
  const script = targets.map((p) => `if (echo x >> '${p}') 2>/dev/null; then echo yes; else echo no; fi`).join('\n');
  const out = spawnSync(JAIL_BWRAP, jailArgv(plan(c, cwd), ['/bin/sh', '-c', script]), { encoding: 'utf8' });
  assert.equal(out.stdout, 'no\nno\nyes\n', out.stderr);
});

test('claude-config card: a copy that points at the live .git gets no write to it', async (t) => {
  const c = await configFloor(t);
  const cwd = path.join(c.scratch(), 'pointed');
  put(cwd, '.git', `gitdir: ${path.join(c.r.live, '.git')}\n`);
  for (const provider of PROVIDERS) noLiveGit(c, plan(c, cwd, provider), provider);
});

test('claude-config card: no folder a real spawn names opens the live .git', async (t) => {
  const c = await configFloor(t);
  const { cwd } = await c.start();
  const live = path.join(c.r.live, '.git');
  const agent = c.f.hive.registry().agents[AGENT];
  const dir = path.join(c.hiveRoot, 'agents', AGENT);
  put(c.scratch(), 'pointed/.git', `gitdir: ${live}\n`);
  fs.symlinkSync(live, path.join(c.scratch(), 'linked'));
  const pointed = path.join(c.scratch(), 'pointed');
  // What hiveSetup.ts hands the provider's own sandbox: the git dirs of the start folder and of the extra folders.
  const found = [...gitDirsOf(pointed), ...agentGitDirs(pointed, [c.r.live]), path.join(c.scratch(), 'linked'), path.join(live, 'hooks')];
  assert.ok(found.includes(live), 'the start folder leads to the live .git');
  const listed = c.f.hive.sandboxWritableDirs(agent, dir, c.hiveRoot, [cwd, ...gitDirsOf(cwd), ...found]);
  assert.deepEqual(listed.map((d) => fs.realpathSync(d)).filter((d) => inside(d, live)), []);
  assert.ok(listed.includes(path.join(cwd, '.git')), 'the copy keeps its own git dir');
  const boss = c.f.hive.sandboxWritableDirs({ ...agent, isGod: true }, dir, c.hiveRoot, [live]);
  assert.ok(boss.includes(live), 'the Boss is not narrowed');
  // The jail plan, with the live repo named as an extra folder and as a project repo.
  for (const provider of PROVIDERS) for (const at of [cwd, pointed]) {
    noLiveGit(c, plan(c, at, provider, { extraWritable: found, mainTrees: [c.r.live] }), provider);
    const holds = plan(c, at, provider, { extraWritable: [c.r.live] });
    assert.ok(holds.gitMetaReadOnly?.includes(live), `${provider}: a writable ~/.claude keeps its .git read-only`);
  }
});

test('claude-config copy: a new session of the same agent keeps its edits', async (t) => {
  const c = await configFloor(t);
  const first = await c.start();
  c.edit({ [RULE]: 'mine\n', 'rules/new.md': 'new\n' }, first.cwd);
  const second = await c.start();
  assert.equal(second.cwd, first.cwd);
  assert.equal(read(second.cwd, RULE), 'mine\n');
  assert.equal(read(second.cwd, 'rules/new.md'), 'new\n');
  assert.equal(git(c.r.live, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1, 'no worktree of the live repo');
});

for (const state of ['open', 'failed']) {
  test(`claude-config copy: a reassigned card starts from the proposed commit (${state})`, async (t) => {
    const c = await configFloor(t);
    const a = await c.start();
    c.edit({ [RULE]: 'from A\n' }, a.cwd);
    await c.finish(a.cwd);
    assert.deepEqual(c.claude()?.paths, [RULE]);
    // Camp gives nobody a card whose review is open, so a card changes hands after the review.
    await c.sendBack();
    if (state === 'failed') c.f.hive.patchTask(ID, { claudeChange: { ...c.claude(), failed: 'the live file changed' } });

    c.assign(OTHER);
    const b = await c.start(OTHER);
    assert.equal(read(b.cwd, RULE), 'from A\n', 'B starts at the commit A proposed');
    c.edit({ [HOOK]: 'from B\n' }, b.cwd);
    await c.finish(b.cwd, {}, OTHER);
    assert.deepEqual(c.claude().paths, [HOOK, RULE], "B's done holds the whole change");

    put(a.cwd, 'rules/unsent.md', 'A never sent this\n');
    await c.sendBack();
    const again = await c.start();
    assert.equal(read(again.cwd, RULE), 'from A\n');
    assert.equal(read(again.cwd, HOOK), 'from B\n', "A starts at B's commit, not on A's old copy");
    const kept = fs.readdirSync(c.scratch()).filter((d) => fs.existsSync(path.join(c.scratch(), d, 'rules/unsent.md')));
    assert.equal(kept.length, 1, "A's older copy is kept under another name");
    assert.notEqual(path.join(c.scratch(), kept[0]), again.cwd);
  });
}

test('claude-config copy: the new assignee keeps its edits across sessions', async (t) => {
  const c = await configFloor(t);
  await c.proposed({ [RULE]: 'from A\n' });
  await c.sendBack();
  c.assign(OTHER);
  const first = await c.start(OTHER);
  assert.equal(read(first.cwd, RULE), 'from A\n');
  c.edit({ [HOOK]: 'from B\n' }, first.cwd);
  const second = await c.start(OTHER);
  assert.equal(second.cwd, first.cwd);
  assert.equal(read(second.cwd, HOOK), 'from B\n');
});

test('claude-config copy: a reassigned card does not start from a declined change', async (t) => {
  const c = await configFloor(t);
  await c.asked({ [RULE]: 'declined text\n' });
  const { head } = c.claude();
  await c.answer('no');
  c.assign(OTHER);
  const b = await c.start(OTHER);
  assert.equal(read(b.cwd, RULE), 'v1\n', 'the copy starts at live main');
  assert.match(String(b.copyNote), /\bno\b/, "the start line gives Lime's answer");
  assert.ok(String(b.copyNote).includes(head.slice(0, 7)), 'and names the declined commit');
  c.edit({ [HOOK]: 'from B\n' }, b.cwd);
  await c.finish(b.cwd, {}, OTHER);
  assert.deepEqual(c.claude().paths, [HOOK]);
});

test('claude-config copy: a reopened card does not start from a dropped change', async (t) => {
  const c = await configFloor(t);
  await c.proposed({ [RULE]: 'dropped text\n' });
  await c.drop();
  assert.equal(c.cardRef(), '', 'the drop removed the ref');
  c.reopen();
  const { cwd } = await c.start();
  assert.equal(read(cwd, RULE), 'v1\n');
});

test('claude-config copy: a reassigned card names the earlier unsent copy', async (t) => {
  const c = await configFloor(t);
  const a = await c.start();
  c.edit({ [RULE]: 'never sent\n' }, a.cwd);
  c.assign(OTHER);
  const b = await c.start(OTHER);
  assert.equal(read(b.cwd, RULE), 'v1\n');
  assert.ok(String(b.copyNote).includes(a.cwd), 'the start line names the earlier copy');
});

test('claude-config copy: a card from before the deploy keeps its branch work', async (t) => {
  const c = await configFloor(t);
  const branch = `${AGENT}/${ID}`;
  const old = path.join(c.scratch(), 'claude-old-worktree');
  git(c.r.live, 'worktree', 'add', '-q', '-b', branch, old);
  c.edit({ [RULE]: 'old branch work\n' }, old);
  git(old, 'commit', '-qam', 'old work');
  c.f.hive.patchTask(ID, { branch });
  const s = await c.start();
  assert.notEqual(fs.realpathSync(s.cwd), fs.realpathSync(old));
  assert.equal(read(s.cwd, RULE), 'old branch work\n');
  assert.ok(String(s.copyNote).includes(old), 'the start line names the old folder');
  assert.ok(!c.card().branch, 'the stored branch is cleared');
  await c.finish(s.cwd);
  assert.deepEqual(c.claude()?.paths, [RULE]);
  assert.ok(c.f.openReview(), 'the done is accepted');
});
