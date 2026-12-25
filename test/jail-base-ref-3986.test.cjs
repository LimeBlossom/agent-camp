'use strict';
// Card 3986: inside the worker jail a worker commits to its own branches but cannot move a project's base branch
// (projects.json "base"); only Camp's merge tool, outside the jail, advances it. The jail pins the base ref read-only
// (and binds the refs folders above it in place so they cannot be renamed away); the Boss and reviewer profiles are unchanged.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync, readFileSync } = require('node:fs');
const { join, dirname } = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { JAILED, liveJailSkip, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');
const { until } = require('../test-support/wait.cjs');
const { msToFileDeadline } = require('../test-support/mcp-session.cjs');

const { jailPlan, jailArgv, JAIL_BWRAP, JAIL_PIN_SENTINEL } = loadTs('src/main/agentJail.ts');

const ID = 'grookey-test01';
const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });

/** A main repo whose base is `base` (checked out on a side branch, so a push to the base is judged by the pin alone),
 *  and the worker's worktree in its scratch folder. `packed`: the base ref lives only in packed-refs. */
function fixture(base = 'master', { packed = false } = {}) {
  const root = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-base-ref-')));
  const home = join(root, 'home');
  const gameDev = join(root, 'GameDev');
  const main = join(gameDev, 'Game');
  const hive = join(root, 'hive');
  const agentDir = join(hive, 'agents', ID);
  const scratchRoot = join(root, 'scratch');
  const worktree = join(scratchRoot, ID, 'wt');
  for (const d of [home, main, agentDir, join(hive, 'bin'), join(scratchRoot, ID)]) mkdirSync(d, { recursive: true });
  writeFileSync(join(main, 'a.txt'), 'a\n');
  git(main, 'init', '-q', '-b', base);
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'init');
  git(main, 'checkout', '-q', '-b', 'side');
  if (packed) git(main, 'pack-refs', '--all');
  git(main, 'worktree', 'add', '-q', '-b', 'grookey/fix', worktree, base);
  return { root, home, gameDev, main, hive, agentDir, scratchRoot, worktree, base };
}

function planFor(f, over = {}) {
  return jailPlan({
    provider: 'claude', agentId: ID, home: f.home, agentDir: f.agentDir, hiveRoot: f.hive,
    scratchRoot: f.scratchRoot, cwd: f.worktree, extraWritable: [f.gameDev], runtimeDirs: [],
    mainTrees: [f.main], baseRefs: [{ repo: f.main, base: f.base }], ...over
  });
}
const refFile = (f) => join(f.main, '.git', 'refs', 'heads', ...f.base.split('/'));

test('the worker plan lays the base ref read-only after the writable git binds, with the refs folders above it pinned', () => {
  const f = fixture('lime/local');
  try {
    const r = planFor(f);
    assert.equal(r.ok, true, r.error);
    const g = join(f.main, '.git');
    const holder = join(g, 'refs', 'heads', 'lime');
    assert.deepEqual(r.plan.baseRefsReadOnly, [holder], 'the folder holding the ref is pinned, not the ref file: a rename of the file detaches a file bind');
    assert.deepEqual(r.plan.baseRefPins, [join(g, 'refs'), join(g, 'refs', 'heads')]);
    const argv = jailArgv(r.plan, ['true']);
    const at = (flag, p) => argv.findIndex((a, i) => a === flag && argv[i + 1] === p);
    assert.ok(at('--ro-bind', holder) > at('--bind', g), 'the read-only folder lands over the writable git dir');
    assert.ok(at('--bind', join(g, 'refs', 'heads')) > at('--bind', g) && at('--bind', join(g, 'refs', 'heads')) < at('--ro-bind', holder));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('a base that lives only in packed-refs is written loose first, so it can be bound', () => {
  const f = fixture('master', { packed: true });
  try {
    assert.equal(existsSync(refFile(f)), false, 'fixture: packed only');
    const tip = git(f.main, 'rev-parse', 'refs/heads/master').stdout.trim();
    const r = planFor(f);
    assert.equal(r.ok, true, r.error);
    assert.equal(readFileSync(refFile(f), 'utf8').trim(), tip);
    const heads = join(f.main, '.git', 'refs', 'heads');
    assert.deepEqual(r.plan.baseRefsReadOnly, [heads]);
    assert.deepEqual(r.plan.baseRefOwn, [join(heads, 'grookey')], 'own branch folder stays writable inside the read-only heads');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('a packed-only base with a held <base>.lock refuses the launch and leaves the lock alone', () => {
  const f = fixture('master', { packed: true });
  try {
    const lock = refFile(f) + '.lock';
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, '');
    const r = planFor(f);
    assert.equal(r.ok, false, 'a base that cannot be pinned refuses the plan instead of leaving refs/heads writable');
    assert.match(r.error, /locked/);
    assert.equal(existsSync(lock), true);
    assert.equal(existsSync(refFile(f)), false, 'no loose ref while another writer holds the lock');
    assert.equal(existsSync(refFile(f) + '.jail-tmp'), false);
    rmSync(lock);
    const again = planFor(f);
    assert.equal(again.ok, true, again.error);
    assert.equal(existsSync(lock), false, 'no lock left after a pin');
    assert.ok(existsSync(refFile(f)));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('the Boss and the reviewer get no base pin, and a repo with no such branch is skipped', () => {
  const f = fixture();
  try {
    for (const profile of ['boss', 'reviewer']) {
      const r = planFor(f, { profile, net: { dir: f.hive, node: process.execPath, proxyPort: 1, loopbackPorts: [] } });
      assert.equal(r.ok, true, r.error);
      assert.equal(r.plan.baseRefsReadOnly, undefined, profile);
    }
    const r = planFor(f, { baseRefs: [{ repo: f.main, base: 'no-such-branch' }] });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.plan.baseRefsReadOnly, undefined);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

const bwrapWorks = existsSync(JAIL_BWRAP) && spawnSync(JAIL_BWRAP, ['--ro-bind', '/', '/', 'true']).status === 0;

const JAIL_UP = 'jail-up';

/** Starts a jail that says it is up on its stderr (so every mount exists), then waits for a line on its stdin before
 *  running `script`. Both signals use the child's own pipes, not files this process must see in the scratch folder.
 *  A jail that exits before it is up fails here with bwrap's own message. A live jail that says nothing cannot be told
 *  from a slow one, so `hung` (the runner's file deadline, as for MCP sessions) kills it and fails either wait. */
async function longLivedJail(f, plan, script, { bwrap = JAIL_BWRAP, hung = AbortSignal.timeout(Math.floor(msToFileDeadline())) } = {}) {
  const held = `echo ${JAIL_UP} >&2; read go || exit; ${script}`;
  const child = spawn(bwrap, jailArgv(plan, ['/bin/sh', '-c', held]),
    { cwd: f.worktree, stdio: ['pipe', 'ignore', 'pipe'], signal: hung, killSignal: 'SIGKILL' });
  let stderr = '';
  let closed = false;
  child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  child.on('error', (e) => { stderr += e.message; }); // a failed spawn or an abort; 'close' still follows
  child.stdin.on('error', () => {}); // the jail died before its release: the caller's asserts report it
  const done = new Promise((res) => child.on('close', () => { closed = true; res(); }));
  // A whole line: bwrap's own messages ("setting up uid map") must not count.
  const up = () => stderr.split('\n').includes(JAIL_UP);
  // fileDeadline tells the merge gate the file ran out of time, with the load as it did.
  const inTime = () => {
    if (!hung.aborted) return;
    const fileDeadline = { load1: os.loadavg()[0], cpus: os.cpus().length };
    throw Object.assign(new Error(`the jail hung until the test file deadline: ${stderr}`), { fileDeadline });
  };
  try {
    await until(() => closed || up());
    inTime();
    assert.ok(up(), `the jail exited before its script ran: ${stderr}`);
  } catch (e) {
    child.kill('SIGKILL');
    throw e;
  }
  return { child, release: async () => { child.stdin.end('go\n'); await done; inTime(); return stderr; } };
}

/** A stand-in bwrap, so the handshake is checked where the live tests skip. */
function fakeBwrap(f, body) {
  const p = join(f.root, 'fake-bwrap');
  writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return p;
}

test('a jail that closes before it is up fails the wait with its own message', async () => {
  const f = fixture();
  try {
    const bwrap = fakeBwrap(f, 'echo "bwrap: setting up uid map: refused" >&2; exit 1');
    await assert.rejects(longLivedJail(f, planFor(f).plan, 'true', { bwrap }), /before its script ran: bwrap: setting up uid map/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('a jail that never says it is up is killed at the deadline, and the wait fails', async () => {
  const f = fixture();
  try {
    const hung = new AbortController();
    const started = longLivedJail(f, planFor(f).plan, 'true', { bwrap: fakeBwrap(f, 'exec cat >/dev/null'), hung: hung.signal });
    hung.abort();
    await assert.rejects(started, /hung until the test file deadline/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('a held jail runs its script only when released', async () => {
  const f = fixture();
  let jail;
  try {
    // Runs the command after "--" with no isolation.
    const bwrap = fakeBwrap(f, 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"');
    const out = join(f.root, 'out');
    jail = await longLivedJail(f, planFor(f).plan, `echo ran > ${out}`, { bwrap });
    assert.equal(existsSync(out), false, 'held until the release');
    await jail.release();
    assert.equal(readFileSync(out, 'utf8'), 'ran\n');
  } finally { jail?.child.kill(); rmSync(f.root, { recursive: true, force: true }); }
});

test('live: a jailed worker cannot move the base; its own branch commits, rebases and deletes; the merge outside still fast-forwards', { skip: liveJailSkip(JAILED, bwrapWorks) }, () => {
  for (const base of ['master', 'lime/local']) {
    const f = fixture(base, { packed: base === 'master' });
    try {
      const r = planFor(f);
      assert.equal(r.ok, true, r.error);
      const before = git(f.main, 'rev-parse', `refs/heads/${base}`).stdout.trim();
      const run = (script) => spawnSync(JAIL_BWRAP, jailArgv(r.plan, ['/bin/sh', '-c', script]), { encoding: 'utf8', cwd: f.worktree });
      const ok = (script) => { const res = run(script); assert.equal(res.status, 0, `${script}\n${res.stderr}`); };
      const fails = (script) => assert.notEqual(run(script).status, 0, `${script} should fail`);
      const G = 'git -c user.name=t -c user.email=t@t';
      ok(`${G} commit -q --allow-empty -m own`);
      fails(`${G} update-ref refs/heads/${base} HEAD`);
      fails(`${G} push -q . HEAD:${base}`);
      fails(`${G} branch -f ${base} HEAD`);
      fails(`${G} update-ref -d refs/heads/${base}`);
      git(f.main, 'checkout', '-q', base);
      fails(`cd ${f.main} && ${G} merge -q --ff-only grookey/fix`);
      git(f.main, 'checkout', '-q', 'side');
      fails(`mv ${join(f.main, '.git', 'refs', 'heads')} ${join(f.main, '.git', 'refs', 'h2')}`);
      fails(`mv ${join(f.main, '.git', 'refs')} ${join(f.main, '.git', 'r2')}`);
      if (base.includes('/')) fails(`mv ${join(f.main, '.git', 'refs', 'heads', 'lime')} ${join(f.main, '.git', 'refs', 'heads', 'l2')}`);
      run(`${G} pack-refs --all`);
      assert.equal(git(f.main, 'rev-parse', `refs/heads/${base}`).stdout.trim(), before, `${base} did not move`);
      ok(`${G} rebase -q ${base}`);
      ok(`${G} branch grookey/tmp/one && ${G} branch -D grookey/tmp/one`);
      ok(`${G} branch grookey/tmp/two ${base} && ${G} branch -D grookey/tmp/two`);
      // Camp's merge tool runs outside the jail: the base still fast-forwards there.
      git(f.main, 'checkout', '-q', base);
      const ff = git(f.main, 'merge', '-q', '--ff-only', 'grookey/fix');
      assert.equal(ff.status, 0, ff.stderr);
      assert.equal(git(f.main, 'rev-parse', `refs/heads/${base}`).stdout.trim(), git(f.main, 'rev-parse', 'grookey/fix').stdout.trim());
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('live: one long-lived jail still cannot move the base after the merge tool outside advances it', { skip: liveJailSkip(JAILED, bwrapWorks) }, async () => {
  for (const base of ['master', 'lime/local']) {
    const f = fixture(base);
    let jail;
    try {
      const r = planFor(f);
      assert.equal(r.ok, true, r.error);
      const out = join(f.scratchRoot, ID, 'out');
      const G = 'git -c user.name=t -c user.email=t@t';
      jail = await longLivedJail(f, r.plan, `${G} update-ref refs/heads/${base} HEAD; echo $? > ${out}`);
      // The merge tool outside advances the base (git replaces the ref file by rename) while the jail runs.
      git(f.worktree, 'commit', '-q', '--allow-empty', '-m', 'work');
      git(f.main, 'checkout', '-q', base);
      assert.equal(git(f.main, 'merge', '-q', '--ff-only', 'grookey/fix').status, 0);
      const merged = git(f.main, 'rev-parse', `refs/heads/${base}`).stdout.trim();
      const stderr = await jail.release();
      assert.notEqual(readFileSync(out, 'utf8').trim(), '0', `update-ref inside the running jail must fail\n${stderr}`);
      assert.equal(git(f.main, 'rev-parse', `refs/heads/${base}`).stdout.trim(), merged, 'the base stayed where the merge put it');
    } finally { jail?.child.kill(); rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('the pinned folder keeps a sentinel, so git pack-refs and branch -D outside never empty and remove it', () => {
  for (const base of ['master', 'lime/local']) {
    const f = fixture(base);
    try {
      const r = planFor(f);
      assert.equal(r.ok, true, r.error);
      const holder = r.plan.baseRefsReadOnly[0];
      assert.ok(existsSync(join(holder, JAIL_PIN_SENTINEL)), 'sentinel written in ' + holder);
      git(f.main, 'branch', base + '-x', base);
      assert.equal(git(f.main, 'pack-refs', '--all').status, 0);
      assert.equal(git(f.main, 'branch', '-D', base + '-x').status, 0);
      assert.equal(existsSync(refFile(f)), false, 'pack-refs pruned the loose base');
      assert.ok(existsSync(join(holder, JAIL_PIN_SENTINEL)), 'the folder (and the mount on it) survives');
      const refs = git(f.main, 'for-each-ref', '--format=%(refname)', 'refs/heads').stdout.trim().split('\n').sort();
      assert.deepEqual(refs, ['refs/heads/' + base, 'refs/heads/grookey/fix', 'refs/heads/side'].sort(), 'git does not read the sentinel as a ref');
      assert.equal(git(f.main, 'fsck', '--no-progress').status, 0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('every ref folder the jail binds survives git pack-refs and branch -D outside, the branch grants included', () => {
  for (const base of ['master', 'lime/local']) {
    const f = fixture(base);
    try {
      // A card keeps its branch when it changes hands, so the worker also holds a prefix that is not its own (card 1465).
      const inherited = join(f.scratchRoot, ID, 'inherited');
      git(f.main, 'worktree', 'add', '-q', '-b', 'tepig/card', inherited, base);
      const r = planFor(f);
      assert.equal(r.ok, true, r.error);
      const own = r.plan.baseRefOwn ?? [];
      assert.equal(own.length, base === 'master' ? 2 : 0, 'fixture: a base in refs/heads grants the own and the inherited prefix');
      const bound = [...r.plan.baseRefPins, ...r.plan.baseRefsReadOnly, ...own];
      const gone = () => bound.filter((d) => !existsSync(d));
      assert.equal(git(f.main, 'pack-refs', '--all').status, 0);
      assert.deepEqual(gone(), [], 'removing a folder detaches the mounts on it');
      for (const wt of [f.worktree, inherited]) assert.equal(git(f.main, 'worktree', 'remove', wt).status, 0);
      assert.equal(git(f.main, 'branch', '-D', 'grookey/fix', 'tepig/card').status, 0);
      assert.deepEqual(gone(), []);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('live: a long-lived jail still cannot move the base after git pack-refs --all outside prunes the loose ref', { skip: liveJailSkip(JAILED, bwrapWorks) }, async () => {
  for (const base of ['master', 'lime/local']) {
    const f = fixture(base);
    let jail;
    try {
      const r = planFor(f);
      assert.equal(r.ok, true, r.error);
      const before = git(f.main, 'rev-parse', 'refs/heads/' + base).stdout.trim();
      const out = join(f.scratchRoot, ID, 'out');
      const G = 'git -c user.name=t -c user.email=t@t';
      jail = await longLivedJail(f, r.plan, `${G} commit -q --allow-empty -m w; own=$?; ${G} update-ref refs/heads/${base} HEAD; echo $own $? > ${out}`);
      assert.equal(git(f.main, 'pack-refs', '--all').status, 0);
      assert.equal(existsSync(refFile(f)), false, 'the loose base is gone outside');
      const stderr = await jail.release();
      const [commit, updateRef] = readFileSync(out, 'utf8').trim().split(' ');
      assert.equal(commit, '0', `the running jail can still commit to its own branch\n${stderr}`);
      assert.notEqual(updateRef, '0', 'update-ref inside the running jail must fail');
      assert.equal(git(f.main, 'rev-parse', 'refs/heads/' + base).stdout.trim(), before, 'the base did not move');
    } finally { jail?.child.kill(); rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('a project repo outside the worker main trees keeps its refs read-only (not pinned, packed base not written loose)', () => {
  const f = fixture('master', { packed: true });
  const other = join(f.root, 'Other');
  mkdirSync(other, { recursive: true });
  try {
    git(other, 'init', '-q', '-b', 'master');
    writeFileSync(join(other, 'o.txt'), 'o\n');
    git(other, 'add', '.');
    git(other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'o');
    git(other, 'pack-refs', '--all');
    const r = planFor(f, { baseRefs: [{ repo: other, base: 'master' }] });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.plan.baseRefsReadOnly, undefined);
    assert.equal(r.plan.baseRefPins, undefined);
    assert.equal(existsSync(join(other, '.git', 'refs', 'heads', 'master')), false, 'packed ref left alone');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('a base advanced between the packed read and the loose write is not rolled back', () => {
  const f = fixture('master', { packed: true });
  const shim = join(f.root, 'shim');
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  mkdirSync(shim, { recursive: true });
  // The shim answers rev-parse of the base, then advances the base as the merge tool would before the jail writes it.
  writeFileSync(join(shim, 'git'), '#!/bin/sh\n' + realGit + ' "$@"; rc=$?\n' +
    'case "$*" in *"rev-parse --verify -q refs/heads/master"*) ' + realGit + ' -C "' + f.main + '" update-ref refs/heads/master "$(' + realGit + ' -C "' + f.main + '" rev-parse side)";; esac\nexit $rc\n', { mode: 0o755 });
  const oldPath = process.env.PATH;
  try {
    git(f.main, 'commit', '-q', '--allow-empty', '-m', 'second');
    const newSha = git(f.main, 'rev-parse', 'side').stdout.trim();
    const oldSha = git(f.main, 'rev-parse', 'master').stdout.trim();
    assert.notEqual(newSha, oldSha);
    process.env.PATH = shim + ':' + oldPath;
    planFor(f);
    process.env.PATH = oldPath;
    assert.equal(git(f.main, 'rev-parse', 'master').stdout.trim(), newSha, 'base was advanced and must stay advanced');
  } finally { process.env.PATH = oldPath; rmSync(f.root, { recursive: true, force: true }); }
});
