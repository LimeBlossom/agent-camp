'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

// ensureClaudePermissionsAccepted() writes below os.homedir(). Redirect both
// home variables before loading config.ts so this test can never touch the
// user's real Claude configuration.
const realHome = process.env.HOME;
const realUserProfile = process.env.USERPROFILE;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-claude-trust-start-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
assert.equal(os.homedir(), home, 'home redirect failed; refusing to run against the real home');

const userData = path.join(home, 'user-data');
const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: { app: { getPath: () => userData } }
};

const { ensureClaudePermissionsAccepted } = loadTs('src/main/config.ts');
const projectConfigPath = path.join(home, '.claude.json');
const cardCwd = path.join(home, '.hive-scratch', 'agent', 'repo-4719');

test.beforeEach(() => {
  fs.rmSync(projectConfigPath, { recursive: true, force: true });
  fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
});
test.after(() => {
  if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
  if (realUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realUserProfile;
  fs.rmSync(home, { recursive: true, force: true });
});

// Card 4837: a card worktree started without trust crash-looped on Claude's trust prompt because the
// trust write could fail silently. The caller must be told, so it can refuse the start with a reason.
test('reports trusted for a folder it wrote trust for', () => {
  const r = ensureClaudePermissionsAccepted(cardCwd);
  assert.equal(r.trusted, true);
  assert.equal(JSON.parse(fs.readFileSync(projectConfigPath, 'utf8')).projects[cardCwd].hasTrustDialogAccepted, true);
});

test('reports not trusted, with a reason, when ~/.claude.json cannot be parsed', () => {
  const bad = '{"projects": {';
  fs.writeFileSync(projectConfigPath, bad, 'utf8');
  const origWarn = console.warn; console.warn = () => {};
  let r;
  try { r = ensureClaudePermissionsAccepted(cardCwd); } finally { console.warn = origWarn; }
  assert.equal(r.trusted, false);
  assert.match(r.reason, /claude\.json/);
  assert.equal(fs.readFileSync(projectConfigPath, 'utf8'), bad, 'unparsable config is left untouched');
});

test('reports not trusted when the config cannot be written', () => {
  fs.mkdirSync(projectConfigPath); // a directory where the file should be
  const origWarn = console.warn; console.warn = () => {};
  let r;
  try { r = ensureClaudePermissionsAccepted(cardCwd); } finally { console.warn = origWarn; }
  assert.equal(r.trusted, false);
  assert.ok(r.reason);
});

test('writes through a rename: no temp file is left and other projects are kept', () => {
  fs.writeFileSync(projectConfigPath, JSON.stringify({ numStartups: 3, projects: { '/other': { hasTrustDialogAccepted: true, x: 1 } } }), { mode: 0o600 });
  assert.equal(ensureClaudePermissionsAccepted(cardCwd).trusted, true);
  const c = JSON.parse(fs.readFileSync(projectConfigPath, 'utf8'));
  assert.equal(c.numStartups, 3);
  assert.equal(c.projects['/other'].x, 1);
  assert.deepEqual(fs.readdirSync(home).filter((f) => f.includes('.tmp')), []);
  assert.equal(fs.statSync(projectConfigPath).mode & 0o777, 0o600);
});

test('no folder to trust is trivially trusted', () => {
  assert.equal(ensureClaudePermissionsAccepted().trusted, true);
});

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' });
const readProjects = () => JSON.parse(fs.readFileSync(projectConfigPath, 'utf8')).projects;
const trusted = (dir) => readProjects()[dir]?.hasTrustDialogAccepted === true;
function repoWithWorktrees(main, ...worktrees) {
  fs.mkdirSync(main, { recursive: true });
  git(main, 'init', '-q');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'i');
  for (const wt of worktrees) git(main, 'worktree', 'add', '-q', '-b', path.basename(wt), wt);
}

// Card 691: another running claude wrote its older copy of ~/.claude.json over the file after Camp's
// read-back, and the worker exited on "Trust this repository?". Claude Code (2.1.357, 2.1.358) starts
// a worktree without the prompt when either the worktree or its main checkout is trusted, and the
// main checkout's entry, written once, is in every copy loaded since.
test('a worktree stays trusted when an older copy of the config lands after the check', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(home, 'repos-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [main, first, second] = ['main', 'first', 'second'].map((n) => path.join(base, n));
  repoWithWorktrees(main, first, second);

  assert.equal(ensureClaudePermissionsAccepted(first).trusted, true);
  const olderCopy = fs.readFileSync(projectConfigPath, 'utf8');
  assert.equal(ensureClaudePermissionsAccepted(second).trusted, true);
  assert.equal(trusted(second), true, 'the worktree keeps its own entry');
  fs.writeFileSync(projectConfigPath, olderCopy, 'utf8');

  assert.equal(trusted(second), false, 'the overwrite dropped the worktree entry');
  assert.equal(trusted(main), true, 'the main checkout is still trusted, so the start does not prompt');
  assert.equal(trusted(base), false, 'no parent folder is trusted');
});

test('a worktree of a repo at the home folder does not trust the home folder', (t) => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'md-claude-trust-homewt-')) + '/wt';
  t.after(() => {
    fs.rmSync(path.join(home, '.git'), { recursive: true, force: true });
    fs.rmSync(path.dirname(wt), { recursive: true, force: true });
  });
  repoWithWorktrees(home, wt);

  assert.equal(ensureClaudePermissionsAccepted(wt).trusted, true);
  assert.equal(trusted(wt), true);
  assert.equal(trusted(home), false);
});

test('a folder inside a plain checkout trusts only itself', (t) => {
  const main = fs.realpathSync(fs.mkdtempSync(path.join(home, 'plain-')));
  t.after(() => fs.rmSync(main, { recursive: true, force: true }));
  repoWithWorktrees(main);
  const sub = path.join(main, 'sub');
  fs.mkdirSync(sub);

  assert.equal(ensureClaudePermissionsAccepted(sub).trusted, true);
  assert.deepEqual(Object.keys(readProjects()), [sub]);
});
