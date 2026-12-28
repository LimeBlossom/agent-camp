'use strict';
// LitRPGEngine, a TypeScript text game: a card for it can be proposed, its worker can work, and the merge gate runs the
// game's own tests and type check (projects.json `suite`) instead of reading the worker's test line.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { memoryHive } = require('../test-support/memory-hive.cjs');

const { VALID_PROJECTS } = loadTs('src/main/campTools.ts');
const { getProposeMcpTools } = loadTs('src/main/cardProposals.ts');
const { GAME_PROJECTS } = loadTs('src/shared/noSonnet.ts');
const { addedPlayerText } = loadTs('src/main/playerTextInspiration.ts');
const { projectJailedEnv } = loadTs('src/main/projects.ts');
const { mergeProjects, suiteForRepo } = loadTs('src/main/workspacePaths.ts');
const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { runCampMergeSuite } = loadTs('src/main/campMergeSuite.ts');
const { linkWorktreeDeps } = loadTs('src/main/worktreeDeps.ts');
const { jailPlan } = loadTs('src/main/agentJail.ts');
const { fileKnownRedFixCard } = loadTs('src/main/flakeCard.ts');

const NAME = 'LitRPGEngine';
const SUITE = { tests: ['test/*.test.ts'], typecheck: 'tsconfig.json', concurrency: 2 };
const APP_MODULES = path.join(__dirname, '..', 'node_modules');

const tempDir = (t, tag) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `camp-litrpg-${tag}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const hiveWith = (t, projects) => {
  const root = tempDir(t, 'hive');
  if (projects) fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify(projects));
  return root;
};
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
const put = (root, file, text) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};

/** A game repo shaped like the engine: TypeScript run straight by node, node_modules out of git. */
function gameRepo(t) {
  const repo = tempDir(t, 'game');
  git(repo, 'init', '-q', '-b', 'next');
  put(repo, '.gitignore', 'node_modules/\n');
  put(repo, 'package.json', JSON.stringify({ type: 'module', devDependencies: { typescript: '*' } }));
  put(repo, 'tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, module: 'nodenext', target: 'esnext', allowImportingTsExtensions: true, noEmit: true, types: [] }, include: ['src'] }));
  put(repo, 'src/add.ts', 'export const add = (a: number, b: number): number => a + b;\n');
  put(repo, 'test/add.test.ts', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.ts';\ntest('adds', () => assert.equal(add(1, 2), 3));\n");
  git(repo, 'add', '.gitignore', 'package.json', 'tsconfig.json', 'src', 'test');
  git(repo, 'commit', '-qm', 'base');
  fs.symlinkSync(APP_MODULES, path.join(repo, 'node_modules'));
  // The link above stands in for the checkout's own npm ci.
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '/node_modules\n');
  return repo;
}
function branch(repo, name, file, text) {
  git(repo, 'checkout', '-qb', name, 'next');
  put(repo, file, text);
  git(repo, 'add', file);
  git(repo, 'commit', '-qm', name);
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'next');
  return head;
}

test('the project is offered to proposals once projects.json lists it, and is a game', (t) => {
  assert.ok(VALID_PROJECTS.includes(NAME));
  const listed = hiveWith(t, [{ name: NAME, repo: '/tmp/x', base: 'next' }]);
  const offered = (root) => getProposeMcpTools(root).find((tool) => tool.name === 'propose_card').inputSchema.properties.project.enum;
  assert.ok(offered(listed).includes(NAME));
  assert.ok(offered(hiveWith(t)).includes(NAME));
  assert.ok(GAME_PROJECTS.includes(NAME));
});

test('player text is read from the game code and content, not from ids and keys', () => {
  const diff = (file, line) => `diff --git a/${file} b/${file}\n+${line}\n`;
  const read = (file, line) => addedPlayerText('/repos/LitRPGEngine-next', diff(file, line));
  assert.deepEqual(read('content/effects/meal.ts', "  says: 'You heal a little.', on: 'beside',"), ['You heal a little.']);
  assert.deepEqual(read('content/games/plain.json', '  "pitch": "Eat what you kill.", "world": "wilds",'), ['Eat what you kill.']);
  assert.deepEqual(read('src/fight.ts', 'return `${name} falls to the ground.`;'), ['${name} falls to the ground.']);
  assert.deepEqual(read('src/fight.ts', "throw new Error('no such person here');"), []);
  assert.deepEqual(read('test/fight.test.ts', "const said = 'You heal a little.';"), []);
});

test('the suite setting reaches the merge deps; a bad one stops the project merging', (t) => {
  const root = hiveWith(t, [
    { name: NAME, repo: '/repos/game', base: 'next', suite: SUITE },
    { name: 'Shell', repo: '/repos/shell', suite: { tests: ['--import=/tmp/evil.js'] } },
    { name: 'Typo', repo: '/repos/typo', suite: { tests: ['test/*.test.ts'], typeCheck: 'tsconfig.json' } },
    { name: 'PokeCamp', repo: '/repos/camp', suite: { tests: ['true.test.js'] } }
  ]);
  const got = mergeProjects(root);
  assert.deepEqual(got.suites, { [NAME]: SUITE });
  assert.equal(got.repos.Shell, undefined);
  assert.equal(got.repos.Typo, undefined);
  assert.equal(got.repos.Camp, '/repos/camp');
  assert.equal(got.problems.length, 3, got.problems.join('\n'));
  assert.deepEqual(suiteForRepo(got, '/repos/game'), SUITE);
  assert.equal(suiteForRepo(got, '/repos/camp'), undefined);
});

test('a done for a suite project waits for the gate, with no test line asked of the worker', (t) => {
  const repo = gameRepo(t);
  branch(repo, 'w1/card', 'src/more.ts', 'export const two = 2;\n');
  const root = hiveWith(t, [{ name: NAME, repo, base: 'next', suite: SUITE }]);
  const { repos, bases, suites } = mergeProjects(root);
  const card = { id: 'c1', title: 'more', assignee: 'w1', status: 'doing', project: NAME, branch: 'w1/card' };
  const done = { act: 'done', to: 'boss', subject: 'c1 done', body: 'Finished. branch w1/card' };
  const out = handleHarnessFfMerge('w1', done, [card], { repos, bases, suites }, [{ id: 'w1', name: 'w1' }]);
  assert.equal(out?.kind, 'pending-suite', JSON.stringify(out));
});

test('the queued gate hands the project suite to the runner', async () => {
  const BASE = 'b'.repeat(40);
  const TIP = 'c'.repeat(40);
  const fakeGit = (cwd, args) => ({ status: 0, stdout: args[0] === 'rev-parse' ? (String(args[args.length - 1]).includes('next') ? BASE : TIP) + '\n' : '', stderr: '' });
  const m = memoryHive({ git: fakeGit });
  m.hive.setFfMergeDeps({ repos: { [NAME]: '/game' }, bases: { [NAME]: 'next' }, suites: { [NAME]: SUITE }, git: fakeGit });
  let seen;
  m.hive.campSuiteRunner = async (candidate, options) => { seen = options.suite; return { ok: true, line: 'green' }; };
  m.hive.queueCampSuite({ repo: '/game', target: 'next', branch: 'w1/card', worktree: '.', base: BASE, candidate: TIP }, () => true, () => undefined);
  await m.hive.campSuiteQueue;
  assert.deepEqual(seen, SUITE);
});

test('the gate runs the game tests and type check on the candidate', async (t) => {
  const repo = gameRepo(t);
  const base = git(repo, 'rev-parse', 'next');
  const run = (candidate) => runCampMergeSuite({ repo, base, candidate }, { suite: SUITE });

  const green = await run(branch(repo, 'w1/green', 'src/more.ts', 'export const two = 2;\n'));
  assert.equal(green.ok, true, JSON.stringify(green));
  assert.match(green.line, /tsc --noEmit -p tsconfig\.json clean.*1 tests, 0 failed/);

  const red = await run(branch(repo, 'w1/red', 'src/add.ts', 'export const add = (a: number, b: number): number => a - b;\n'));
  assert.equal(red.ok, false);
  assert.match(red.failing.join(), /add\.test\.ts: adds/);

  // node strips the types, so only the type check can see this one.
  const typed = await run(branch(repo, 'w1/typed', 'src/bad.ts', "export const n: number = 'one';\n"));
  assert.equal(typed.ok, false, JSON.stringify(typed));
  assert.match(typed.reason, /src\/bad\.ts.*error TS2322/);
});

test('a checkout with no node_modules holds the merge and blames no branch', async (t) => {
  const repo = gameRepo(t);
  const head = git(repo, 'rev-parse', 'next');
  fs.unlinkSync(path.join(repo, 'node_modules'));
  const got = await runCampMergeSuite({ repo, base: head, candidate: head }, { suite: SUITE });
  assert.equal(got.ok, false);
  assert.deepEqual(got.failing, []);
  assert.match(got.reason, /could not verify.*npm ci/);
});

test('the dependency link does not make a worker clone dirty', async (t) => {
  const repo = gameRepo(t);
  const clone = path.join(tempDir(t, 'clone'), 'c');
  execFileSync('git', ['clone', '-q', repo, clone]);
  assert.equal((await linkWorktreeDeps(repo, clone)).skipped, false);
  assert.equal(git(clone, 'status', '--porcelain'), '');
});

test('an agent jail sets the variables projects.json names, and only *_JAILED ones', (t) => {
  const root = hiveWith(t, [{ name: NAME, repo: null, jailedEnv: 'LITRPG_JAILED' }, { name: 'X', repo: null, jailedEnv: 'LD_PRELOAD' }]);
  assert.deepEqual(projectJailedEnv(root), ['LITRPG_JAILED']);
  const scratch = tempDir(t, 'scratch');
  fs.mkdirSync(path.join(scratch, 'w1'));
  fs.mkdirSync(path.join(root, 'agents', 'w1'), { recursive: true });
  const got = jailPlan({ provider: 'claude', agentId: 'w1', home: tempDir(t, 'home'), agentDir: path.join(root, 'agents', 'w1'), hiveRoot: root, scratchRoot: scratch, cwd: path.join(scratch, 'w1'), extraWritable: [], runtimeDirs: [], mainTrees: [] });
  assert.equal(got.ok, true, got.error);
  assert.equal(got.plan.env.LITRPG_JAILED, '1');
});

test('a fix card for a red game test belongs to the game', (t) => {
  const root = hiveWith(t, [{ name: NAME, repo: '/repos/game', suite: SUITE }]);
  const added = [];
  const hive = { root: () => root, appends: { unwritten: () => '' }, readLedger: () => [{ id: 'c1', status: 'doing' }], addTask: (card) => added.push(card) > 0, patchTask: () => true, appendLog: () => {} };
  fileKnownRedFixCard.call(hive, 'c1', ['test/add.test.ts: adds'], { repo: '/repos/game', target: 'next' });
  fileKnownRedFixCard.call(hive, 'c1', ['test/other.test.cjs: x'], { repo: '/repos/camp', target: 'lime/local' });
  assert.deepEqual(added.map((card) => card.project), [NAME, 'PokeCamp']);
});
