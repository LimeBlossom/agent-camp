'use strict';
// A jailed worker whose cwd or extra folder holds a harness merge target (GT, HoHo, Camp)
// must not write that main tree's files: on 2026-11-25 Grookey ran a python edit with cwd
// in the GT main tree and the dirty file blocked the ff merge. Its worktree still commits
// through the main repo's .git, so that one folder stays writable.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { JAILED, liveJailSkip, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');

const { jailPlan, jailArgv, JAIL_BWRAP } = loadTs('src/main/agentJail.ts');

const ID = 'grookey-test01';
const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });

function fixture() {
  const base = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-main-tree-')));
  const home = join(base, 'home');
  const gameDev = join(base, 'GameDev');
  const main = join(gameDev, 'GravityTactics');
  const other = join(gameDev, 'Sketches');
  const hive = join(base, 'hive');
  const agentDir = join(hive, 'agents', ID);
  const scratchRoot = join(base, 'scratch');
  const worktree = join(scratchRoot, ID, 'GT-wt');
  for (const d of [home, main, other, agentDir, join(hive, 'bin'), join(scratchRoot, ID)]) mkdirSync(d, { recursive: true });
  writeFileSync(join(main, 'Overlay.cs'), 'master\n');
  git(main, 'init', '-q', '-b', 'master');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'init');
  git(main, 'worktree', 'add', '-q', '-b', 'grookey/fix', worktree);
  return { base, home, gameDev, main, other, hive, agentDir, scratchRoot, worktree };
}

function planFor(f, over = {}) {
  return jailPlan({
    provider: 'claude', agentId: ID, home: f.home, agentDir: f.agentDir, hiveRoot: f.hive,
    scratchRoot: f.scratchRoot, cwd: f.main, extraWritable: [f.gameDev], runtimeDirs: [],
    mainTrees: [f.main, join(f.base, 'missing-repo'), ''], ...over
  });
}

test('a merge target inside a writable extra folder is laid read-only, its .git kept writable', () => {
  const f = fixture();
  try {
    const r = planFor(f);
    assert.equal(r.ok, true, r.error);
    assert.ok(r.plan.writable.includes(f.gameDev), 'the extra folder itself stays writable');
    assert.ok(r.plan.readOnly.includes(f.main), 'the main tree is read-only');
    assert.deepEqual(r.plan.gitOver, [join(f.main, '.git')], 'only its git dir is bound back writable');
    const argv = jailArgv(r.plan, ['true']);
    const at = (flag, p) => argv.findIndex((a, i) => a === flag && argv[i + 1] === p);
    assert.ok(at('--ro-bind', f.main) > at('--bind', f.gameDev), 'read-only bind lands over the writable parent');
    assert.ok(at('--bind', join(f.main, '.git')) > at('--ro-bind', f.main), '.git is bound back after the read-only main tree');
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});

test('a main tree that holds the agent folder or scratch folder is not laid read-only', () => {
  const f = fixture();
  try {
    const r = planFor(f, { mainTrees: [f.base] });
    assert.equal(r.ok, true, r.error);
    assert.ok(!r.plan.readOnly.includes(f.base), 'covering the agent folder would make it read-only');
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});

// Inside an agent's own jail bwrap cannot nest, and every fails() below would pass vacuously.
const bwrapWorks = existsSync(JAIL_BWRAP) && spawnSync(JAIL_BWRAP, ['--ro-bind', '/', '/', 'true']).status === 0;

test('live: the main tree refuses edits while the worktree commits and the rest of GameDev stays writable', { skip: liveJailSkip(JAILED, bwrapWorks) }, () => {
  const f = fixture();
  try {
    const r = planFor(f);
    assert.equal(r.ok, true, r.error);
    const run = (script) => spawnSync(JAIL_BWRAP, jailArgv(r.plan, ['/bin/sh', '-c', script]), { encoding: 'utf8' });
    const ok = (script) => { const res = run(script); assert.equal(res.status, 0, `${script}\n${res.stderr}`); return res.stdout; };
    const fails = (script) => assert.notEqual(run(script).status, 0, `${script} should fail`);
    fails(`cd '${f.main}' && python3 -c "open('Overlay.cs','w').write('leak')"`);
    fails(`touch '${f.main}/NEW.cs'`);
    assert.equal(ok(`cat '${f.main}/Overlay.cs'`), 'master\n');
    ok(`git -C '${f.main}' status --short`);
    ok(`cd '${f.worktree}' && echo fixed > Overlay.cs && git -c user.name=t -c user.email=t@t commit -qam fix`);
    ok(`touch '${f.other}/scratch-note.txt'`);
    assert.equal(git(f.main, 'status', '--porcelain').stdout, '', 'main tree stays clean');
    assert.match(git(f.main, 'log', '-1', '--format=%s', 'grookey/fix').stdout, /^fix/);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});
