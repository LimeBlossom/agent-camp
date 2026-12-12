'use strict';

// Running a Python tool's unittest writes __pycache__/*.pyc; the harness once parked those as a leftover-work commit.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');

test('a generated .pyc under tools/ is ignored by git', () => {
  const rel = 'tools/codemode-compare/__pycache__/x.cpython-312.pyc';
  const out = execFileSync('git', ['check-ignore', '--no-index', '-v', rel], { cwd: repoRoot, encoding: 'utf8' });
  assert.match(out, /\.gitignore/);
});

test('a bare .pyc outside __pycache__ is ignored too', () => {
  const out = execFileSync('git', ['check-ignore', '--no-index', 'tools/stray.pyc'], { cwd: repoRoot, encoding: 'utf8' });
  assert.match(out, /stray\.pyc/);
});
