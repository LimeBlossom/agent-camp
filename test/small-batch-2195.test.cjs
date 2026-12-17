'use strict';
// Card 2195/2237: commitsByCard maps the commits of a range to the card ids their messages name.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { commitsByCard } = loadTs('src/main/smallBatch.ts');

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

