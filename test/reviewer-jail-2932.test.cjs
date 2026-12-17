'use strict';

// Card 2932: the reviewer runs in a read-only jail profile, so the filesystem refuses its writes outside its own
// agent folder, scratch and /tmp; the Bash-parsing reviewer guard (reviewerGuard.ts, card 2446) is gone.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { JAILED, liveJailSkip, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');
const { effective } = require('../test-support/jail-mounts.cjs');
const { hiveSource, indexSource } = require('../test-support/main-source.cjs');

const ROOT = join(__dirname, '..');
const { jailPlan, jailArgv, isJailed, JAIL_BWRAP } = loadTs('src/main/agentJail.ts');

const REVIEWER = 'sprig-rv01';
const WORKER = 'pika-wk01';

function git(cwd, ...a) {
  return spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
}

function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(join(jailFixtureRoot(), 'reviewer-jail-test-')));
  const home = join(base, 'home');
  const src = join(base, 'src');
  const project = join(src, 'Game');
  const hive = join(base, 'hive');
  const agentDir = join(hive, 'agents', REVIEWER);
  const workerDir = join(hive, 'agents', WORKER);
  const scratchRoot = join(base, 'scratch');
  const scratch = join(scratchRoot, REVIEWER);
  const palace = join(base, 'palace');
  for (const d of [join(home, '.ssh'), join(home, '.claude'), project, join(agentDir, 'outbox'), join(agentDir, 'inbox'), workerDir,
    join(hive, 'bin'), join(hive, 'research'), join(hive, 'vault-inbox'), scratch, join(scratchRoot, WORKER), palace]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(join(agentDir, 'memory.md'), '# memory\n');
  fs.writeFileSync(join(hive, 'tasks.json'), '{}');
  fs.writeFileSync(join(project, 'README.md'), 'project file\n');
  spawnSync('git', ['init', '-q', '-b', 'main', project]);
  git(project, 'add', 'README.md');
  git(project, 'commit', '-q', '-m', 'init');
  const worktree = join(scratchRoot, WORKER, 'Game-wt');
  git(project, 'worktree', 'add', '-q', '-b', 'pika/card', worktree);
  return { base, home, src, project, hive, agentDir, workerDir, scratchRoot, scratch, palace, worktree };
}

function reviewerPlan(f, over = {}) {
  return jailPlan({
    provider: 'claude', agentId: REVIEWER, home: f.home, agentDir: f.agentDir, hiveRoot: f.hive, scratchRoot: f.scratchRoot,
    cwd: f.agentDir, extraWritable: [f.src, f.palace], runtimeDirs: [], mainTrees: [f.project], profile: 'reviewer', ...over
  });
}

const cleanup = (f) => fs.rmSync(f.base, { recursive: true, force: true });

test('reviewer profile: only its agent folder, scratch, CLI state and /tmp are writable', () => {
  const f = fixture();
  try {
    const r = reviewerPlan(f);
    assert.equal(r.ok, true, r.error);
    const argv = jailArgv(r.plan, ['/bin/true']);
    for (const p of [f.agentDir, join(f.agentDir, 'outbox', 'm.json'), join(f.agentDir, 'inbox'), join(f.agentDir, 'memory.md'),
      join(f.scratch, 'review', 'x'), join(f.home, '.claude', 'projects', 'p.jsonl')]) {
      assert.equal(effective(argv, p), 'write', p);
    }
    assert.equal(effective(argv, '/tmp/x'), 'hidden', '/tmp is a private writable tmpfs');
    for (const p of [f.worktree, join(f.worktree, 'README.md'), f.project, join(f.project, '.git'), join(f.project, '.git', 'objects'),
      join(f.project, '.git', 'refs', 'heads'), join(f.project, '.git', 'worktrees', 'Game-wt'), f.src, join(f.src, 'Other'),
      f.hive, join(f.hive, 'tasks.json'), join(f.hive, 'research', 'x.md'), join(f.hive, 'vault-inbox', 'x.md'), f.workerDir,
      join(f.scratchRoot, WORKER)]) {
      assert.notEqual(effective(argv, p), 'write', p);
    }
    assert.deepEqual(r.plan.gitOver, [], 'no main-tree git dir is bound writable again');
  } finally { cleanup(f); }
});

test('reviewer profile: a cwd worktree in its own scratch does not open the main repo git dir', () => {
  const f = fixture();
  try {
    const own = join(f.scratch, 'Game-review');
    assert.equal(git(f.project, 'worktree', 'add', '-q', '--detach', own).status, 0);
    const r = reviewerPlan(f, { cwd: own });
    assert.equal(r.ok, true, r.error);
    const argv = jailArgv(r.plan, ['/bin/true']);
    assert.notEqual(effective(argv, join(f.project, '.git', 'objects')), 'write');
    assert.notEqual(effective(argv, join(f.project, '.git', 'refs')), 'write');
  } finally { cleanup(f); }
});

test('the worker profile is unchanged: research and extra folders stay writable for a worker', () => {
  const f = fixture();
  try {
    const r = reviewerPlan(f, { profile: undefined, agentId: WORKER, agentDir: f.workerDir, cwd: f.workerDir });
    assert.equal(r.ok, true, r.error);
    const argv = jailArgv(r.plan, ['/bin/true']);
    assert.equal(effective(argv, join(f.hive, 'research', 'x.md')), 'write');
    assert.equal(effective(argv, join(f.palace, 'x')), 'write');
  } finally { cleanup(f); }
});

test('live: a jailed reviewer cannot touch a worktree, commit in it or rsync into a repo; reads and scratch writes work', { skip: liveJailSkip(JAILED, fs.existsSync(JAIL_BWRAP)) }, () => {
  const f = fixture();
  try {
    const r = reviewerPlan(f);
    assert.equal(r.ok, true, r.error);
    const run = (cmd) => spawnSync(JAIL_BWRAP, jailArgv(r.plan, ['/bin/sh', '-c', cmd]), { encoding: 'utf8' });
    const q = (p) => `'${p}'`;
    const headBefore = git(f.worktree, 'rev-parse', 'HEAD').stdout.trim();
    assert.notEqual(run(`touch ${q(join(f.worktree, 'x'))}`).status, 0, 'touch in a worker worktree');
    assert.ok(!fs.existsSync(join(f.worktree, 'x')));
    assert.notEqual(run(`git -C ${q(f.worktree)} -c user.name=t -c user.email=t@t commit -q --allow-empty -m jailed`).status, 0, 'commit in a worker worktree');
    assert.equal(git(f.worktree, 'rev-parse', 'HEAD').stdout.trim(), headBefore);
    if (fs.existsSync('/usr/bin/rsync')) {
      fs.writeFileSync(join(f.scratch, 'payload.txt'), 'p');
      assert.notEqual(run(`rsync ${q(join(f.scratch, 'payload.txt'))} ${q(f.project + '/')}`).status, 0, 'rsync into a repo');
      assert.ok(!fs.existsSync(join(f.project, 'payload.txt')));
    }
    assert.notEqual(run(`echo x > ${q(join(f.hive, 'research', 'x.md'))}`).status, 0, 'hive research');
    const log = run(`git -C ${q(f.worktree)} log --oneline -1`);
    assert.equal(log.status, 0, log.stderr);
    assert.match(log.stdout, /init/);
    if (fs.existsSync('/usr/bin/rg')) assert.equal(run(`rg -q project ${q(f.project)}`).status, 0, 'rg reads a repo');
    const own = run(`echo r > ${q(join(f.scratch, 'notes.txt'))} && echo m > ${q(join(f.agentDir, 'outbox', 'm.json'))} && echo t > /tmp/t`);
    assert.equal(own.status, 0, own.stderr);
    const clone = join(f.scratch, 'Game-review');
    const c = run(`git clone -q --shared --no-checkout ${q(f.project)} ${q(clone)} && git -C ${q(clone)} checkout -q --detach ${headBefore}`);
    assert.equal(c.status, 0, c.stderr + ' (a shared clone at the head sha in the reviewer scratch is how it tests a branch)');
    assert.ok(fs.existsSync(join(clone, 'README.md')));
  } finally { cleanup(f); }
});

test('isJailed counts the reviewer named by reviewerIdOf, listed or not', () => {
  assert.equal(isJailed({}, REVIEWER, REVIEWER), true);
  assert.equal(isJailed({ sandboxedAgents: [] }, REVIEWER, REVIEWER), true);
  assert.equal(isJailed({}, WORKER, REVIEWER), false);
  assert.equal(isJailed({}, WORKER, undefined), false);
  assert.equal(isJailed({ sandboxedAgents: [WORKER] }, WORKER, REVIEWER), true);
});

// ---- index.ts wiring, run from the source with stubs ----

function indexFns(names, bindings) {
  const src = indexSource();
  const sf = ts.createSourceFile('index.ts', src, ts.ScriptTarget.ES2022, true);
  const found = new Map();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && names.includes(st.name.text)) found.set(st.name.text, st.getText(sf));
  }
  for (const n of names) assert.ok(found.has(n), 'index.ts has no top-level function ' + n);
  const js = ts.transpileModule([...found.values()].join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText;
  return new Function(...Object.keys(bindings), js + '\nreturn { ' + names.join(', ') + ' };')(...Object.values(bindings));
}

function spawnWiring({ cfg = {}, jail = { ok: true, plan: { env: {}, net: { dir: '/x', loopbackPorts: [] } } } } = {}) {
  const logged = [];
  const profiles = [];
  const fns = indexFns(['applyAgentJail'], {
    readConfig: () => cfg,
    isJailed,
    jailSupports: () => true,
    refuseUnjailableProvider: (id, name, provider) => ({ ok: false, error: 'unjailable ' + provider }),
    agentJail: (id, provider, cwd, localOnly, profile) => { profiles.push(profile ?? 'worker'); return jail; },
    startAgentJailProxy: async () => null,
    console: { error() {}, warn() {}, log() {} },
    hive: { appendLog: (e) => logged.push(e), registry: () => ({ godId: 'god' }), reviewerId: () => REVIEWER },
    jailRefusals: { refused() {} },
    liveSessions: new Map(),
    bossJailOn: () => true,
    bossJailRefusal: (why) => 'Boss sandbox: ' + why,
    bossGhToken: () => undefined
  });
  return { ...fns, logged, profiles };
}

const optsFor = (id) => ({ id: 'pty-1', cwd: '/h', args: [], env: {}, hive: { id, name: id } });

test('spawn: the reviewer is jailed with the reviewer profile though sandboxedAgents does not list it', async () => {
  const plan = { env: {}, net: { dir: '/x', loopbackPorts: [] } };
  const w = spawnWiring({ cfg: { sandboxedAgents: [] }, jail: { ok: true, plan } });
  const opts = optsFor(REVIEWER);
  assert.equal(await w.applyAgentJail(opts, 'claude', false), null);
  assert.equal(opts.jail, plan);
  assert.deepEqual(w.profiles, ['reviewer']);
});

test('spawn: a reviewer whose jail cannot be built is refused, never started unjailed', async () => {
  const w = spawnWiring({ jail: { ok: false, error: 'bwrap is not installed' } });
  const opts = optsFor(REVIEWER);
  const r = await w.applyAgentJail(opts, 'claude', false);
  assert.equal(r && r.ok, false);
  assert.equal(opts.jail, undefined);
});

test('spawn: an unlisted worker still starts unjailed; a listed one keeps the worker profile', async () => {
  const a = spawnWiring({ cfg: { sandboxedAgents: [] } });
  const opts = optsFor(WORKER);
  assert.equal(await a.applyAgentJail(opts, 'claude', false), null);
  assert.equal(opts.jail, undefined);
  assert.deepEqual(a.profiles, []);
  const b = spawnWiring({ cfg: { sandboxedAgents: [WORKER] } });
  assert.equal(await b.applyAgentJail(optsFor(WORKER), 'claude', false), null);
  assert.deepEqual(b.profiles, ['worker']);
});

test('spawnsJailed counts the reviewer, so its Codex sandbox level and jail providers follow the jail', () => {
  const fns = indexFns(['spawnsJailed'], {
    isJailed, bossJailOn: () => true, hive: { registry: () => ({ godId: 'god' }), reviewerId: () => REVIEWER }
  });
  assert.equal(fns.spawnsJailed({}, REVIEWER), true);
  assert.equal(fns.spawnsJailed({}, WORKER), false);
});

test('agentJail: the reviewer gets no registry extra folder, only the memory palace, and the reviewer profile', () => {
  const seen = [];
  const fns = indexFns(['agentJail'], {
    hive: { root: () => '/hive', registry: () => ({ agents: {} }), workspaceOf: () => ({ extraDirs: ['/src', '~/GameDev'] }), otelEndpoint: () => null },
    jailAvailable: () => true,
    hiveScratchRoot: () => '/scratch',
    mkdirSync() {},
    join: (...p) => p.join('/'),
    dirname: (p) => p.split('/').slice(0, -1).join('/'),
    homedir: () => '/home/u',
    expandTilde: (p) => p.replace(/^~/, '/home/u'),
    memory: { env: () => ({ MEMPALACE_PALACE_PATH: '/palace' }) },
    installJailNet() {},
    readConfig: () => ({}),
    bossLoopbackPorts: () => [],
    jailLoopbackPorts: () => [],
    JAIL_PROXY_PORT: 1,
    mergeRepos: () => ({ Game: '/src/Game' }),
    bossPushScope: () => ({ repos: [] }),
    userRuntimeDir: () => undefined,
    jailPlan: (o) => { seen.push(o); return { ok: true, plan: {} }; },
    projectBases: () => [],
    process: { execPath: '/app/camp' }
  });
  fns.agentJail(REVIEWER, 'claude', '/hive/agents/' + REVIEWER, false, 'reviewer');
  assert.equal(seen[0].profile, 'reviewer');
  assert.deepEqual(seen[0].extraWritable, ['/palace']);
  fns.agentJail(WORKER, 'claude', '/hive/agents/' + WORKER, false);
  assert.ok(seen[1].extraWritable.includes('/src'), 'a worker keeps its extra folders');
});

test('hooks: the jailed-agent net and shell checks count the reviewer', () => {
  const src = fs.readFileSync(join(ROOT, 'src/main/hooks.ts'), 'utf8');
  const calls = src.split('\n').filter((l) => l.includes('isJailed(') && !l.includes('import '));
  assert.ok(calls.length >= 2, 'hooks.ts still asks isJailed');
  for (const c of calls) assert.match(c, /reviewerId\(\)/, c + ' passes the reviewer id');
});

test('the Bash-parsing reviewer guard is gone; only the reviewer mail rule stays', () => {
  assert.equal(fs.existsSync(join(ROOT, 'src/main/reviewerGuard.ts')), false, 'reviewerGuard.ts is deleted');
  for (const [f, text] of [['src/main/hooks.ts', fs.readFileSync(join(ROOT, 'src/main/hooks.ts'), 'utf8')], ['src/main/hive.ts', hiveSource()]]) {
    assert.ok(!text.includes('reviewerGuard'), f + ' no longer imports reviewerGuard');
  }
  const { reviewerMailError } = loadTs('src/main/reviewerMail.ts');
  const boss = (id) => id === 'god-1';
  for (const to of ['boss', 'god', 'harness', 'god-1']) assert.equal(reviewerMailError(to, boss), null, to);
  assert.match(reviewerMailError(WORKER, boss), /^reviewer-mail-boss-only/);
  assert.match(reviewerMailError(undefined, boss), /an unnamed recipient/);
});
