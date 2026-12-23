'use strict';

// The done precheck also runs the tree-scanning static tests (a branch breaks them without changing a test file). Real
// git and node --test, as in done-precheck-git. The entry strings are the ones lime/local da925a8bd printed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { runDonePrecheck } = loadTs('src/main/donePrecheck.ts');

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
}
function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
function commit(repo, message) {
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', message);
}

const CEILING = 'test/main-line-ceiling.test.cjs';
/** A static check in the shape of the real one: every src/*.txt longer than 3 lines is named with its length. */
const CEILING_TEST = [
  "const test = require('node:test'); const assert = require('node:assert/strict'); const fs = require('node:fs'); const path = require('node:path');",
  "const dir = path.join(__dirname, '..', 'src');",
  "test('no src file passes the line ceiling', () => {",
  "  const over = fs.readdirSync(dir).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8').split('\\n').length - 1])",
  "    .filter(([, n]) => n > 3).map(([f, n]) => f + ': ' + n + ' lines > 3');",
  "  assert.deepEqual(over, [], 'split these files instead of raising a cap');",
  "});"
].join('\n');
const lines = (n) => 'x\n'.repeat(n);

/** main holds the static test and src/; each case then edits main (base) and worker/x (branch). */
function floor(t, base = {}, branch = {}, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-precheck-static-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  put(repo, CEILING, CEILING_TEST);
  put(repo, 'src/small.txt', lines(1));
  for (const [rel, text] of Object.entries(base)) put(repo, rel, text);
  commit(repo, 'base');
  git(repo, 'checkout', '-qb', 'worker/x');
  put(repo, 'src/feature.txt', lines(1));
  for (const [rel, text] of Object.entries(branch)) put(repo, rel, text);
  commit(repo, 'worker');
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  put(repo, 'moved.txt', 'x\n');
  commit(repo, 'target moved');
  const tmpRoot = path.join(root, 'tmp');
  fs.mkdirSync(tmpRoot);
  const job = { repo, branch: 'worker/x', head, target: 'main', targetHead: git(repo, 'rev-parse', 'main'), lane: 'camp' };
  return { repo, tmpRoot, run: () => runDonePrecheck(job, { tmpRoot, ...opts }) };
}
const only = { staticTests: [CEILING] };

test('a branch that changes no test file but breaks a static check is refused with the failing test and lines', async (t) => {
  const f = floor(t, {}, { 'src/big.txt': lines(5) }, only);
  const v = await f.run();
  assert.match(v.refusal ?? '', /fails static checks \(test\/main-line-ceiling\.test\.cjs\)/, 'let through: ' + v.evidence);
  assert.match(v.refusal, /no src file passes the line ceiling: 'big\.txt: 5 lines > 3'/);
  assert.match(v.refusal, /Verbatim output:[\s\S]*not ok 1/);
  assert.deepEqual(fs.readdirSync(f.tmpRoot), []);
});

test('a check already red on the target does not refuse a branch that leaves those files alone or shrinks one', async (t) => {
  const red = { 'src/old.txt': lines(6) };
  for (const branch of [{}, { 'src/old.txt': lines(5) }]) {
    const v = await floor(t, red, branch, only).run();
    assert.equal(v.refusal, null, v.refusal);
    assert.match(v.evidence, /already red on main, nothing new: test\/main-line-ceiling\.test\.cjs/);
  }
});

test('a check already red on the target still refuses a branch that grows the over-limit file or adds another', async (t) => {
  const red = { 'src/old.txt': lines(6) };
  const grown = await floor(t, red, { 'src/old.txt': lines(7) }, only).run();
  assert.match(grown.refusal ?? '', /'old\.txt: 7 lines > 3'/, grown.evidence);
  const added = await floor(t, red, { 'src/new.txt': lines(4) }, only).run();
  assert.match(added.refusal ?? '', /New on this branch:\n[^\n]*'new\.txt: 4 lines > 3'\nVerbatim/, added.evidence);
});

test('a red check with no readable run on the target lets the done through and names the check', async (t) => {
  // Crashes on both sides with nothing to tell the crashes apart.
  const v = await floor(t, { [CEILING]: 'process.exit(1);\n' }, {}, only).run();
  assert.equal(v.refusal, null, v.refusal);
  assert.deepEqual(v.unjudgedStatic, [CEILING]);
  assert.match(v.evidence, /red, not compared with main: test\/main-line-ceiling\.test\.cjs/);
});

test('the target is run once per target sha and check, however many branches are compared with it', async (t) => {
  const baseRuns = new Map();
  const f = floor(t, { 'src/old.txt': lines(6) }, {}, { ...only, baseRuns });
  await f.run();
  const first = [...baseRuns.values()];
  assert.equal(first.length, 1);
  const again = await f.run();
  assert.deepEqual([...baseRuns.values()], first);
  assert.match(again.evidence, /already red on main, nothing new/);
});

test('a listed static test the checkout does not have is skipped and named, not failed', async (t) => {
  const v = await floor(t, {}, {}, { staticTests: [CEILING, 'test/not-there.test.cjs'] }).run();
  assert.equal(v.refusal, null);
  assert.deepEqual(v.missingStatic, ['test/not-there.test.cjs']);
  assert.match(v.evidence, /static checks green \(1 file\)/);
});

test('the default list is used when the setting is unset or bad, and an empty list turns the checks off', () => {
  const { staticTestList, DEFAULT_DONE_PRECHECK_STATIC_TESTS: D } = loadTs('src/main/donePrecheckStatic.ts');
  assert.ok(D.includes(CEILING) && D.includes('test/no-fixed-sleeps.test.cjs') && D.includes('test/typecheck.test.cjs'));
  for (const rel of D) assert.ok(fs.existsSync(path.join(__dirname, '..', rel)), rel + ' is in the default list but not in the tree');
  for (const bad of [undefined, null, 'test/a.test.cjs', 5, ['--test-only'], ['test/../../x.test.cjs'], [CEILING, 7]]) {
    assert.deepEqual(staticTestList(bad), D, JSON.stringify(bad));
  }
  assert.deepEqual(staticTestList([]), []);
  assert.deepEqual(staticTestList([CEILING]), [CEILING]);
});
