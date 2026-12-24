'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { codeStateOf } = loadTs('src/main/unityCodeState.ts');

test('the code state follows commits, uncommitted edits and untracked files, not ignored ones', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'md-code-state-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a]);
  const put = (f, body) => fs.writeFileSync(path.join(repo, f), body);
  git('init', '-q');
  fs.mkdirSync(path.join(repo, 'Game'));
  put('.gitignore', 'Library/\n');
  put('Game/a.bin', Buffer.from([0, 1, 2]));
  git('add', '.gitignore', 'Game/a.bin');
  git('commit', '-qm', 'one');
  const project = path.join(repo, 'Game');
  const seen = [await codeStateOf(project)];
  const changed = async (why) => {
    const now = await codeStateOf(project);
    assert.ok(now && !seen.includes(now), why);
    seen.push(now);
  };
  fs.mkdirSync(path.join(project, 'Library'));
  put('Game/Library/cache', 'x');
  assert.equal(await codeStateOf(project), seen[0], 'ignored files are not code');
  put('Game/a.bin', Buffer.from([0, 9, 2]));
  await changed('a tracked binary edit');
  put('new.cs', 'one');
  await changed('an untracked file outside the project folder');
  put('new.cs', 'two');
  await changed('its contents');
  git('add', 'new.cs', 'Game/a.bin');
  git('commit', '-qm', 'two');
  await changed('a commit');
});

test('no repository means no code state', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-code-state-none-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(await codeStateOf(dir), null);
});
