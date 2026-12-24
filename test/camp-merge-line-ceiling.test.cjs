'use strict';

require('../test-support/fixture-identity.cjs');

// The merge gate excused a red line-ceiling test by its first line, which stays the same while the over-limit list
// grows. Real git, the real ceiling test and the real gate run.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { runCampMergeSuite, clearBaselineRuns } = loadTs('src/main/campMergeSuite.ts');

const CEILING = 'test/main-line-ceiling.test.cjs';
const lines = (n) => '//\n'.repeat(n);

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}
function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
function commit(repo, message) {
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/** The target is already red (big.ts over the ceiling); the branch is one commit on top of it. */
async function gate(t, change) {
  clearBaselineRuns();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-ceiling-'));
  t.after(() => rmTree(repo));
  git(repo, 'init', '-q', '-b', 'lime/local');
  put(repo, CEILING, fs.readFileSync(path.join(__dirname, '..', CEILING), 'utf8'));
  put(repo, 'test-support/main-line-allowlist.json', JSON.stringify({ ceiling: 10, caps: {} }));
  put(repo, 'src/main/big.ts', lines(12));
  put(repo, 'src/main/small.ts', lines(3));
  const base = commit(repo, 'base');
  git(repo, 'checkout', '-qb', 'worker/x');
  for (const [rel, text] of Object.entries(change)) put(repo, rel, text);
  const candidate = commit(repo, 'worker');
  return runCampMergeSuite({ kind: 'Camp', repo, base, candidate });
}

test('a branch that adds lines to an over-limit file is refused though the target is red', async (t) => {
  const result = await gate(t, { 'src/main/big.ts': lines(13) });
  assert.equal(result.ok, false, result.line);
  assert.match(result.reason, /passes the line ceiling/);
});

test('a branch that pushes another file over the ceiling is refused though the target is red', async (t) => {
  const result = await gate(t, { 'src/main/small.ts': lines(11) });
  assert.equal(result.ok, false, result.line);
});

test('a branch that leaves the over-limit file alone still merges', async (t) => {
  const result = await gate(t, { 'src/main/small.ts': lines(4) });
  assert.equal(result.ok, true, result.reason);
  assert.match(result.line, /also failing on target/);
});

test('a branch that shrinks the over-limit file still merges', async (t) => {
  const result = await gate(t, { 'src/main/big.ts': lines(11) });
  assert.equal(result.ok, true, result.reason);
});
