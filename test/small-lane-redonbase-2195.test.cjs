'use strict';
// Card 2195: red-on-base for a merged small card uses the pre-merge target tip.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { redOnBase } = loadTs('src/main/redOnBase.ts');

const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

test('redOnBase with a known base is red after the fix is already merged on the target', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'small-rob-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'src.js'), 'module.exports = 1;\n');
    git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'base');
    const before = git(dir, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dir, 'src.js'), 'module.exports = 2;\n');
    fs.mkdirSync(path.join(dir, 'test'));
    fs.writeFileSync(path.join(dir, 'test', 'a.test.cjs'), "require('node:assert').equal(require('../src.js'), 2);\n");
    git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'fix and test');
    const head = git(dir, 'rev-parse', 'HEAD');
    // main already is head: no merge base differs, so only the known base can show red.
    const verdict = await redOnBase(dir, head, before);
    assert.equal(verdict.red, true);
    assert.equal((await redOnBase(dir, head)) ?.red ?? null, null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
