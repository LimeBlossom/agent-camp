'use strict';

// Card task-20261205184815-1956: a test marked todo that fails is node's expected failure. It prints a
// test:fail event and a "not ok ... # TODO" line, while the summary still counts 0 failed and the exit is 0.
// The done-path runner read that as an incomplete suite, so a green branch was refused as unverifiable.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { runCampMergeSuite } = loadTs('src/main/campMergeSuite.ts');
const { summarizeTap } = loadTs('src/main/mergePreflight.ts');

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete GIT_ENV[k];
const git = (cwd, args) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

test('the done-path suite accepts a todo test that fails, with complete green totals', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-suite-'));
  git(repo, ['init', '-q']);
  fs.mkdirSync(path.join(repo, 'test'));
  fs.writeFileSync(path.join(repo, 'test', 'todo.test.cjs'), [
    "const test = require('node:test');",
    "test('passes', () => {});",
    "test('todo fails', { todo: 'known' }, () => { throw new Error('boom'); });",
    "test('todo passes', { todo: true }, () => {});",
    ''
  ].join('\n'));
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'todo fixture']);
  const head = git(repo, ['rev-parse', 'HEAD']);
  const result = await runCampMergeSuite({ repo, candidate: head, base: head });
  assert.equal(result.ok, true, result.ok ? '' : result.reason);
  assert.match(result.line, /3 tests, 0 failed/);
});

test('summarizeTap does not list a todo failure as a failed test', () => {
  const tap = [
    'TAP version 13',
    'ok 1 - passes',
    'not ok 2 - todo fails # TODO known',
    '  ---',
    "  failureType: 'testCodeFailure'",
    "  error: 'boom'",
    '  ...',
    'ok 3 - todo passes # TODO',
    '1..3',
    '# tests 3',
    '# pass 1',
    '# fail 0',
    '# todo 2',
    ''
  ].join('\n');
  const parsed = summarizeTap(tap);
  assert.deepEqual(parsed.failed, []);
  assert.equal(parsed.fail, 0);
});
