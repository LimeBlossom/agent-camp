'use strict';
// Card 2195: a batch is one branch, one commit per card; a red card is rebased out and the rest merge.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { commitsByCard, triageBatch, dropCardCommits } = loadTs('src/main/smallBatch.ts');

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env }).trim();
const put = (dir, f, text) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); };

function batchRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'small-batch-'));
  git(dir, 'init', '-q', '-b', 'main');
  put(dir, 'a.js', 'module.exports = 1;\n'); put(dir, 'b.js', 'module.exports = 1;\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'base');
  const base = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'batch');
  // card-a: a real fix with a test that fails before it
  put(dir, 'a.js', 'module.exports = 2;\n'); put(dir, 'test/a.test.cjs', "require('node:assert').equal(require('../a.js'), 2);\n");
  git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'card-a: fix a');
  // card-b: its test already passes on base, so it proves nothing
  put(dir, 'test/b.test.cjs', "require('node:assert').equal(require('../b.js'), 1);\n");
  git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'card-b: test b');
  // card-c: fix with a failing-before test
  put(dir, 'c.js', 'module.exports = 3;\n'); put(dir, 'test/c.test.cjs', "require('node:assert').equal(require('../c.js'), 3);\n");
  git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'card-c: add c');
  return { dir, base, head: git(dir, 'rev-parse', 'HEAD') };
}

test('commits map to the card ids their messages name', () => {
  const { dir, base, head } = batchRepo();
  try {
    const m = commitsByCard(dir, base, head, ['card-a', 'card-b', 'card-c', 'card-d']);
    assert.equal(m.get('card-a').length, 1);
    assert.equal(m.get('card-d').length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('triage keeps the cards whose test is red on base, flags the rest, and sets aside a card with no commit', async () => {
  const { dir, base, head } = batchRepo();
  try {
    const t = await triageBatch({ worktree: dir, base, head, ids: ['card-a', 'card-b', 'card-c', 'card-d'] });
    assert.deepEqual(t.green, ['card-a', 'card-c']);
    assert.deepEqual(t.red.map((r) => r.id), ['card-b']);
    assert.deepEqual(t.unstarted, ['card-d'], 'a card with no commit goes back to the pool, it is not red');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('dropping the red card rebases only its commit out; the others stay', () => {
  const { dir, base } = batchRepo();
  try {
    assert.equal(dropCardCommits(dir, base, ['card-b']), true);
    const log = git(dir, 'log', '--format=%s', base + '..HEAD');
    assert.deepEqual(log.split('\n').sort(), ['card-a: fix a', 'card-c: add c']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a drop that fails part way restores the branch to where it started', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'small-batch-restore-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    put(dir, 's.js', 'x = 1;\n'); put(dir, 'w.js', 'w = 1;\n');
    git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'base');
    const base = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'batch');
    put(dir, 'w.js', 'w = 2;\n'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'card-w: w');
    put(dir, 's.js', 'x = 2;\n'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'card-x: x');
    put(dir, 's.js', 'x = 3;\n'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'card-y: y builds on x');
    const before = git(dir, 'rev-parse', 'HEAD');
    // card-w drops cleanly, then card-x cannot be rebased out from under card-y.
    assert.equal(dropCardCommits(dir, base, ['card-w', 'card-x']), false);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), before);
    assert.equal(git(dir, 'status', '--porcelain'), '');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a red-on-base check that cannot run is unknown, not red: nothing is dropped', async () => {
  const { dir, base, head } = batchRepo();
  try {
    const t = await triageBatch({ worktree: dir, base, head, ids: ['card-a', 'card-b', 'card-c'], redCheck: async () => null });
    assert.deepEqual(t.unknown.sort(), ['card-a', 'card-b', 'card-c'], 'every card with a test file is unknown when the check cannot run');
    assert.deepEqual(t.red, []);
    const noTest = await triageBatch({ worktree: dir, base, head, ids: ['card-c'], redCheck: async () => ({ red: false, testsOnly: false, files: [], output: '' }) });
    assert.equal(noTest.red.length, 1, 'a check that ran and found it not red is still red');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a commit naming two batch cards cannot be split: both are unknown and nothing is dropped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'small-batch-shared-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    put(dir, 'a.js', '1\n'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'base');
    const base = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'batch');
    put(dir, 'a.js', '2\n'); put(dir, 'test/s.test.cjs', 'x\n'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'card-a: fix, also covers card-b');
    const head = git(dir, 'rev-parse', 'HEAD');
    const t = await triageBatch({ worktree: dir, base, head, ids: ['card-a', 'card-b'], redCheck: async () => ({ red: false, testsOnly: false, files: [], output: '' }) });
    assert.deepEqual(t.unknown.sort(), ['card-a', 'card-b']);
    assert.deepEqual(t.red, []);
    assert.deepEqual(t.green, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a commit with no JS test file (a non-JS repo) is unknown, never rebased out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'small-batch-nojs-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    put(dir, 'a.cs', '1\n'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'base');
    const base = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'batch');
    put(dir, 'a.cs', '2\n'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'card-a: change a');
    const t = await triageBatch({ worktree: dir, base, head: git(dir, 'rev-parse', 'HEAD'), ids: ['card-a'], redCheck: async () => null });
    assert.deepEqual(t.unknown, ['card-a']);
    assert.deepEqual(t.red, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
