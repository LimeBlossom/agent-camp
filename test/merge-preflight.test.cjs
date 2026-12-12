'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergePreflight, strayPaths } = loadTs('src/main/mergePreflight.ts');
const { handleCampMcpCall } = loadTs('src/main/campTools.ts');

const git = (...a) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const commit = (dir, rel, text) => { put(dir, rel, text); git('-C', dir, 'add', rel); git('-C', dir, 'commit', '-qm', rel); };

function repos(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-preflight-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', 'main', repo);
  commit(repo, 'a.txt', 'a');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  commit(wt, 'src/b.ts', 'b');
  return { repo, wt, opts: { repo, worktree: wt, branch: 'feat', target: 'main' } };
}
const byName = (r) => Object.fromEntries(r.checks.map((c) => [c.name, c.status]));

test('strayPaths flags scratch output, not source', () => {
  assert.deepEqual(strayPaths(['src/x.ts', 'a.orig', 'logs/run.log', 'node_modules/x/i.js', 'dist/app.js', 'COMMIT_MSG_TMP', 'docs/out.md']),
    ['a.orig', 'logs/run.log', 'node_modules/x/i.js', 'dist/app.js', 'COMMIT_MSG_TMP']);
});

test('a clean fast-forward branch with passing tests passes every check', (t) => {
  const { opts } = repos(t);
  const r = mergePreflight({ ...opts, testCommand: 'true' });
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(byName(r), { 'clean-tree': 'pass', worktree: 'pass', 'worktree-tip': 'pass', 'fast-forward': 'pass', tests: 'pass', 'no-stray-files': 'pass', trailers: 'pass' });
});

test('co-author trailers: only a Co-Authored-By line naming Claude or Anthropic is an AI trailer', () => {
  const { aiCoAuthorTrailers } = loadTs('src/main/mergePreflight.ts');
  assert.deepEqual(aiCoAuthorTrailers('Fix thing\n\nbody\n\nCo-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>\n'), ['Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>']);
  assert.deepEqual(aiCoAuthorTrailers('co-authored-by: Anthropic <x@y.z>'), ['co-authored-by: Anthropic <x@y.z>']);
  assert.deepEqual(aiCoAuthorTrailers('Co-Authored-By: Jane Dev <jane@example.com>\nClaude is mentioned here'), []);
});

test('preflight refuses a branch whose commit carries an AI co-author trailer, naming the commit', (t) => {
  const { wt, opts } = repos(t);
  put(wt, 'src/c.ts', 'c');
  git('-C', wt, 'add', 'src/c.ts');
  const msgFile = path.join(path.dirname(wt), 'msg.txt');
  fs.writeFileSync(msgFile, 'Add c\n\nCo-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>\n');
  git('-C', wt, 'commit', '-q', '-F', msgFile);
  const sha = git('-C', wt, 'rev-parse', 'HEAD').trim();
  const r = mergePreflight({ ...opts, testCommand: 'true' });
  assert.equal(r.verdict, 'fail');
  assert.equal(byName(r).trailers, 'fail');
  const detail = r.checks.find((c) => c.name === 'trailers').detail;
  assert.match(detail, new RegExp(sha.slice(0, 8)));
  assert.match(detail, /Co-Authored-By: Claude Sonnet 5\.5/);
});

test('preflight passes a branch whose commits carry a human co-author trailer', (t) => {
  const { wt, opts } = repos(t);
  put(wt, 'src/c.ts', 'c');
  git('-C', wt, 'add', 'src/c.ts');
  const msgFile = path.join(path.dirname(wt), 'msg.txt');
  fs.writeFileSync(msgFile, 'Add c\n\nCo-Authored-By: Jane Dev <jane@example.com>\n');
  git('-C', wt, 'commit', '-q', '-F', msgFile);
  assert.equal(byName(mergePreflight({ ...opts, testCommand: 'true' })).trailers, 'pass');
});

test('each check fails on its own problem', (t) => {
  const { repo, wt, opts } = repos(t);
  commit(repo, 'moved.txt', 'target moved');
  commit(wt, 'debug.log', 'x');
  put(wt, 'notes.txt', 'untracked');
  put(repo, 'a.txt', 'dirty');
  const r = mergePreflight({ ...opts, testCommand: 'echo boom; exit 3' });
  assert.equal(r.verdict, 'fail');
  assert.deepEqual(byName(r), { 'clean-tree': 'fail', worktree: 'fail', 'worktree-tip': 'pass', 'fast-forward': 'fail', tests: 'fail', 'no-stray-files': 'fail', trailers: 'pass' });
  assert.match(r.checks.find((c) => c.name === 'no-stray-files').detail, /added: debug\.log/);
  assert.match(r.checks.find((c) => c.name === 'worktree').detail, /untracked: notes\.txt/);
  assert.match(r.checks.find((c) => c.name === 'clean-tree').detail, /target repo: M a\.txt/);
  assert.match(r.checks.find((c) => c.name === 'tests').detail, /exited 3\nboom/);
});

test('no test command fails unless skipTests; the tool returns the checks either way', (t) => {
  const { opts } = repos(t);
  assert.equal(byName(mergePreflight(opts)).tests, 'fail');
  assert.equal(mergePreflight({ ...opts, skipTests: true }).verdict, 'pass');
  const res = handleCampMcpCall('merge_preflight', { ...opts }, { hiveRoot: os.tmpdir(), agentId: 'god' });
  assert.equal(res.isError, undefined);
  assert.equal(JSON.parse(res.content[0].text).verdict, 'fail');
});

// The tests must run at the branch tip. A worktree that is on another branch, or detached at another commit, is refused
// before any test runs, so a green or red result always describes the branch that was asked for.
const marker = (t) => { const m = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'md-marker-')), 'ran'); t.after(() => rmTree(path.dirname(m))); return m; };
const touchCmd = (m) => `touch '${m}'`;

test('a worktree that moved to another branch: the pinned branch tip is merged from the repo, never tested on the wrong checkout (task-20261206170227-2097)', (t) => {
  const { repo, wt, opts } = repos(t);
  git('-C', wt, 'checkout', '-q', '-b', 'other', 'main');
  const m = marker(t);
  const r = mergePreflight({ ...opts, testCommand: `test -f src/b.ts && ${touchCmd(m)}` });
  assert.equal(byName(r)['worktree-tip'], 'pass', JSON.stringify(r.checks));
  assert.equal(byName(r).tests, 'pass', 'the tests ran on a snapshot of feat, which holds src/b.ts');
  assert.equal(r.verdict, 'pass');
  assert.equal(fs.existsSync(m), true);
  assert.equal(git('-C', wt, 'symbolic-ref', '--short', 'HEAD').trim(), 'other', 'the worker worktree is left alone');
});

test('a worktree on another branch with the approved branch gone is still refused', (t) => {
  const { repo, wt, opts } = repos(t);
  git('-C', wt, 'checkout', '-q', '-b', 'other', 'main');
  const r = mergePreflight({ ...opts, branch: 'nobranch', testCommand: 'true' });
  assert.notEqual(r.verdict, 'pass');
});

test('a worktree detached at an older commit is refused with the detached label', (t) => {
  const { repo, wt, opts } = repos(t);
  const mainSha = git('-C', repo, 'rev-parse', 'main').trim();
  git('-C', wt, 'checkout', '-q', '--detach', mainSha);
  const tip = git('-C', repo, 'rev-parse', 'feat').trim();
  const r = mergePreflight({ ...opts, testCommand: 'true' });
  assert.equal(r.verdict, 'fail');
  assert.equal(r.checks.find((c) => c.name === 'worktree-tip').detail, `worktree is on detached HEAD at ${mainSha}, not feat at ${tip}`);
});

test('a worktree detached at the branch tip passes the tip check and runs the tests', (t) => {
  const { repo, wt, opts } = repos(t);
  git('-C', wt, 'checkout', '-q', '--detach', git('-C', repo, 'rev-parse', 'feat').trim());
  const r = mergePreflight({ ...opts, testCommand: 'true' });
  assert.equal(byName(r)['worktree-tip'], 'pass');
  assert.equal(byName(r).tests, 'pass');
  assert.equal(r.verdict, 'pass');
});
