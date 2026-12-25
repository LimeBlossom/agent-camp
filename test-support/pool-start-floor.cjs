'use strict';

/** The floor the pool-start tests stand on (card task-20261222092724-642): a hive, a repo, a holder's worktree and
 *  the assertions both test files share. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');

const scratchRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-park-scratch-')));
process.env.MD_HIVE_SCRATCH_ROOT = scratchRoot;
test.after(() => rmTree(scratchRoot));
const { HiveManager } = loadTs('src/main/hive.ts');
const { cloneFolder, priorAssigneeLine } = loadTs('src/main/cardClone.ts');
const { isCardBlocked } = loadTs('src/shared/waitingOn.ts');
const { isParkCommitSubject } = loadTs('src/shared/parkCommit.ts');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
const put = (dir, name, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
};
/** Fixed commit dates, so which branch is newer never depends on how fast the test ran. */
const OLD = '2020-01-01T00:00:00Z';
const MID = '2021-01-01T00:00:00Z';
const NEW = '2022-01-01T00:00:00Z';
const commitFile = (cwd, name, text, date = OLD, message = `add ${name}`) => {
  put(cwd, name, text);
  git(cwd, 'add', name);
  execFileSync('git', ['commit', '-q', '-m', message], { cwd, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
};
const headName = (cwd) => git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
const touch = (file, date) => fs.utimesSync(file, new Date(date), new Date(date));
const EDITOR = 'UserSettings/EditorUserSettings.asset';

let serial = 0;
/**
 * Pool card `card-pN` claimed by worker wN (assigned: true for a card that is not a pool card). Holder hN has a
 * worktree on hN/card-pN with one commit unless committed is false. unity: the repo is a Unity project that tracks
 * the editor's own settings file.
 */
async function floor(t, { committed = true, assigned = false, unity = false } = {}) {
  const n = `p${++serial}`;
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-park-')));
  t.after(() => rmTree(home));
  const hiveRoot = path.join(home, 'hive');
  const repo = path.join(home, 'repo');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  commitFile(repo, 'README.md', 'init\n');
  if (unity) {
    commitFile(repo, 'ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 6\n');
    commitFile(repo, EDITOR, 'recent: none\n');
  }
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify([{ name: 'TestProj', repo, base: 'main' }]));
  const id = `card-${n}`;
  const holder = `h${n}`;
  const worker = `w${n}`;
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home });
  const agent = (a) => hive.ensureAgent({ id: a, name: a, provider: 'claude', cwd: path.join(home, a) });
  await agent(holder);
  await agent(worker);
  hive.writeTasks([{ id, title: 'T', status: 'doing', kind: 'code', project: 'TestProj', ...(assigned ? {} : { assignment: 'pool' }), assignee: worker, dependsOn: [] }]);
  const live = new Set();
  const turning = new Set();
  hive.isLive = (a) => live.has(a);
  hive.agentAtRestSource = (a) => !turning.has(a);
  const f = {
    home, hiveRoot, repo, id, holder, worker, hive, live, turning,
    branch: `${holder}/${id}`,
    /** A worktree of `who` on who/card, cut from `from`; commit adds one file dated `date`. */
    async worktree(who, { from = 'main', commit = true, date = OLD, dir = 'repo' } = {}) {
      if (who !== holder && who !== worker) await agent(who);
      const wt = path.join(scratchRoot, who, dir);
      git(repo, 'worktree', 'add', '-q', '-b', `${who}/${id}`, wt, from);
      if (commit) commitFile(wt, `work-${who}.txt`, `${who}\n`, date);
      return wt;
    },
    /** A branch of the card with one commit and no worktree. */
    branchOnly(who, { from = 'main', date = NEW } = {}) {
      const tmp = path.join(home, `tmp-${who}`);
      git(repo, 'worktree', 'add', '-q', '-b', `${who}/${id}`, tmp, from);
      commitFile(tmp, `work-${who}.txt`, `${who}\n`, date);
      git(repo, 'worktree', 'remove', tmp);
      return `${who}/${id}`;
    },
    ownWorktree(opts) { return f.worktree(worker, { date: NEW, dir: cloneFolder(repo, id), ...opts }); },
    start: (h = hive, who = worker) => h.workerContext(h.registry().agents[who], hiveRoot, false),
    card: (h = hive) => h.tasks().tasks.find((c) => c.id === id),
    /** Through writeTasks, as the pool writes: it leaves a pool card a pool card. */
    set: (fields) => hive.writeTasks(hive.tasks().tasks.map((c) => (c.id === id ? { ...c, ...fields } : c))),
    record: (answer) => f.set({ dirtyWorktreeResolution: answer }),
    blocked: () => isCardBlocked(f.card(), [f.card()]),
    async sweep() {
      await hive.liftDirtyWaits();
      await hive.liftBranchHeldWaits();
    },
    /** A queued (or, with running, a running) Unity request on a worktree; returns its removal. */
    unity(who, wt, { running = false } = {}) {
      const file = path.join(hiveRoot, 'agents', who, 'unity-requests', ...(running ? ['.running'] : []), 'r.json');
      put(path.dirname(file), 'r.json', JSON.stringify({ project: wt }));
      return () => fs.unlinkSync(file);
    },
    /** A commit hook that rejects every commit; returns its removal. */
    rejectCommits() {
      const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
      put(path.dirname(hook), 'pre-commit', '#!/bin/sh\nexit 1\n');
      fs.chmodSync(hook, 0o755);
      return () => fs.rmSync(hook);
    },
    subject: (ref) => git(repo, 'log', '-1', '--format=%s', ref),
    sha: (ref) => git(repo, 'rev-parse', ref),
    notes: () => String(f.card().notes ?? ''),
    bossMail: () => hive.inbox('god').length
  };
  return f;
}

/** One tracked edit and one new file. */
const dirty = (wt, tag = 'x') => {
  put(wt, 'README.md', `edited ${tag}\n`);
  put(wt, `new-${tag}.txt`, `untracked ${tag}\n`);
};
const assertUntouched = (wt, branch, tag = 'x') => {
  assert.equal(read(wt, 'README.md'), `edited ${tag}\n`);
  assert.equal(read(wt, `new-${tag}.txt`), `untracked ${tag}\n`);
  assert.equal(git(wt, 'diff', '--cached', '--name-only'), '', 'the index is as it was');
  assert.equal(headName(wt), branch);
};
/** The branch's tip is a park commit that holds both files of dirty(). */
const assertParked = (f, branch = f.branch, tag = 'x') => {
  assert.ok(isParkCommitSubject(f.subject(branch)), `${branch} tip is a park commit: ${f.subject(branch)}`);
  assert.equal(git(f.repo, 'show', `${branch}:README.md`), `edited ${tag}`);
  assert.equal(git(f.repo, 'show', `${branch}:new-${tag}.txt`), `untracked ${tag}`);
};
const assertNotParked = (f, branch = f.branch) => assert.ok(!isParkCommitSubject(f.subject(branch)), `${branch} has no park commit`);
const assertWaitsCleared = (f) => {
  const c = f.card();
  assert.equal(c.dirtyWorktreeWait, undefined);
  assert.equal(c.dirtyWorktreeResolution, undefined);
  assert.equal(c.branchHeldWait, undefined);
};
/** A start refused because the holder's files could not be committed, so the card carries a dirty wait. */
async function failedPark(t, opts) {
  const f = await floor(t, opts);
  const wt = await f.worktree(f.holder, { commit: opts?.committed !== false });
  dirty(wt);
  const allow = f.rejectCommits();
  await assert.rejects(f.start());
  assert.equal(f.card().dirtyWorktreeWait?.path, wt);
  return { f, wt, allow };
}
/** An assigned card refused for a dead holder's uncommitted files. */
async function assignedRefusal(t, opts) {
  const f = await floor(t, { assigned: true, ...opts });
  const wt = await f.worktree(f.holder, { commit: opts?.committed !== false });
  dirty(wt);
  await assert.rejects(f.start(), /uncommitted files/);
  assert.equal(f.card().dirtyWorktreeWait?.path, wt);
  return { f, wt };
}

module.exports = {
  git, read, put, OLD, MID, NEW, commitFile, headName, touch, EDITOR, floor, dirty, assertUntouched, assertParked, assertNotParked, assertWaitsCleared, failedPark, assignedRefusal, cloneFolder, priorAssigneeLine, isCardBlocked, isParkCommitSubject, scratchRoot, HiveManager
};
