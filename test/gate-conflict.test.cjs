'use strict';

require('../test-support/fixture-identity.cjs');

// The gate's conflict resolver on real git with a fake agent runner: what the harness accepts, and what it refuses.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { resolveGateConflict, carryGateResolution, asyncGit, parseVerdict, markerLineCount, claudeGateAgent, GATE_CONFLICT_MAX_ROUNDS } = loadTs('src/main/gateConflict.ts');
const { prepareQueuedCampSuite } = loadTs('src/main/harnessFfMerge.ts');
const { claudeHelperArgv } = loadTs('src/main/claudeHelper.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/fix';
const OK = 'Both changes kept.\nVERDICT: {"ok": true, "why": "keeps both lines"}';

const git = (...args) => {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const put = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const commit = (dir, rel, text) => {
  put(dir, rel, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};
const worktrees = (repo) => git('-C', repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));

/** A target and a worker branch that edit the same line of app.txt; with `second`, of second.txt in a second commit too. */
function conflictRepo(t, { second = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-conflict-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'camp');
  const wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'app.txt', 'a\nb\nc\n');
  commit(repo, 'second.txt', 'x\ny\nz\n');
  commit(repo, 'other.txt', 'other\n');
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'app.txt', 'a\nbranch\nc\n');
  if (second) commit(wt, 'second.txt', 'x\nbranch-y\nz\n');
  commit(repo, 'app.txt', 'a\ntarget\nc\n');
  if (second) commit(repo, 'second.txt', 'x\ntarget-y\nz\n');
  return { tmp, repo, wt, base: git('-C', repo, 'rev-parse', TARGET), original: git('-C', repo, 'rev-parse', BRANCH) };
}

/** A fake agent: `resolve(cwd, call)` edits the tree, `review` is the reviewer's reply text. */
function fakeAgent({ resolve, review = OK } = {}) {
  const calls = [];
  const agent = async (request) => {
    calls.push(request);
    if (request.role === 'resolver') {
      const n = calls.filter((c) => c.role === 'resolver').length;
      if (resolve) return resolve(request.cwd, n, request);
      return { ok: true, text: 'done' };
    }
    return typeof review === 'function' ? review(request) : { ok: true, text: review };
  };
  return { agent, calls };
}
const keepBoth = (cwd) => {
  put(cwd, 'app.txt', 'a\nbranch+target\nc\n');
  return { ok: true, text: 'kept both' };
};
const run = (f, agent) => resolveGateConflict({ repo: f.repo, target: TARGET, branch: BRANCH, base: f.base, original: f.original }, { git: asyncGit, agent, now: Date.now });

test('a resolver that fixes it and a reviewer that passes it give a scratch-rebase shaped result and leave the worker alone', async (t) => {
  const f = conflictRepo(t);
  const { agent, calls } = fakeAgent({ resolve: keepBoth });
  const out = await run(f, agent);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.plan.base, f.base);
  assert.equal(out.plan.rebasedFrom, f.original);
  assert.notEqual(out.plan.candidate, f.original);
  assert.equal(git('-C', f.repo, 'show', `${out.plan.candidate}:app.txt`), 'a\nbranch+target\nc');
  assert.equal(spawnSync('git', ['-C', f.repo, 'merge-base', '--is-ancestor', f.base, out.plan.candidate]).status, 0);
  assert.deepEqual(out.plan.resolution.files, ['app.txt']);
  assert.equal(out.plan.resolution.resolved, out.plan.candidate);
  assert.equal(out.plan.resolution.original, f.original);
  assert.equal(out.plan.resolution.verdict.ok, true);
  assert.equal(git('-C', f.repo, 'rev-parse', BRANCH), f.original, 'the worker ref is untouched');
  assert.equal(git('-C', f.wt, 'rev-parse', 'HEAD'), f.original, 'the worker checkout is untouched');
  assert.equal(worktrees(f.repo).length, 2, 'the scratch worktree is gone');
  assert.deepEqual(calls.map((c) => c.role), ['resolver', 'reviewer']);
  assert.match(calls[0].prompt, /app\.txt/);
  assert.match(calls[1].prompt, /branch\+target/);
  assert.equal(calls[0].model, 'claude-opus-5-5');
});

test('a branch with two conflicting commits is resolved stop by stop', async (t) => {
  const f = conflictRepo(t, { second: true });
  const { agent, calls } = fakeAgent({
    resolve: (cwd, n) => {
      if (n === 1) put(cwd, 'app.txt', 'a\nbranch+target\nc\n');
      else put(cwd, 'second.txt', 'x\nbranch-y+target-y\nz\n');
      return { ok: true, text: 'ok' };
    }
  });
  const out = await run(f, agent);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.rounds, 2);
  assert.deepEqual(out.plan.resolution.files.sort(), ['app.txt', 'second.txt']);
  assert.equal(git('-C', f.repo, 'show', `${out.plan.candidate}:second.txt`), 'x\nbranch-y+target-y\nz');
  assert.equal(calls.filter((c) => c.role === 'resolver').length, 2);
  assert.equal(worktrees(f.repo).length, 2);
});

test('a resolver that leaves conflict markers fails the gate, and no reviewer runs', async (t) => {
  const f = conflictRepo(t);
  const { agent, calls } = fakeAgent({ resolve: () => ({ ok: true, text: 'done' }) });
  const out = await run(f, agent);
  assert.equal(out.ok, false);
  assert.match(out.reason, /app\.txt still has conflict markers/);
  assert.deepEqual(out.files, ['app.txt']);
  assert.deepEqual(calls.map((c) => c.role), ['resolver']);
  assert.equal(worktrees(f.repo).length, 2);
});

test('a resolver that edits a file outside the conflict fails the gate', async (t) => {
  const f = conflictRepo(t);
  const { agent } = fakeAgent({ resolve: (cwd) => { keepBoth(cwd); put(cwd, 'other.txt', 'tampered\n'); return { ok: true, text: 'x' }; } });
  const out = await run(f, agent);
  assert.equal(out.ok, false);
  assert.match(out.reason, /outside the conflict: other\.txt/);
  assert.equal(worktrees(f.repo).length, 2);
});

test('a resolver that creates a new file fails the gate', async (t) => {
  const f = conflictRepo(t);
  const { agent } = fakeAgent({ resolve: (cwd) => { keepBoth(cwd); put(cwd, 'notes.txt', 'new\n'); return { ok: true, text: 'x' }; } });
  const out = await run(f, agent);
  assert.equal(out.ok, false);
  assert.match(out.reason, /outside the conflict: notes\.txt/);
});

test('a resolver run that fails or times out fails the gate with its reason', async (t) => {
  const f = conflictRepo(t);
  const { agent } = fakeAgent({ resolve: () => ({ ok: false, reason: 'the resolver timed out after 10 min' }) });
  const out = await run(f, agent);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'the resolver timed out after 10 min');
  assert.equal(worktrees(f.repo).length, 2);
});

test('a reviewer that says no fails the gate with its reason', async (t) => {
  const f = conflictRepo(t);
  const { agent } = fakeAgent({ resolve: keepBoth, review: 'It drops the target line.\nVERDICT: {"ok": false, "why": "drops the target change"}' });
  const out = await run(f, agent);
  assert.equal(out.ok, false);
  assert.match(out.reason, /rejected it: drops the target change/);
  assert.equal(worktrees(f.repo).length, 2);
});

test('a reviewer with garbage, a missing verdict, a malformed one or no run fails closed', async (t) => {
  for (const review of [
    'looks fine to me', 'VERDICT: yes', 'VERDICT: {"ok": "true", "why": "x"}', 'VERDICT: {"ok": true}', 'VERDICT: {"ok": true, "why": "x", "extra": 1}',
    () => ({ ok: false, reason: 'the reviewer timed out after 5 min' })
  ]) {
    const f = conflictRepo(t);
    const { agent } = fakeAgent({ resolve: keepBoth, review });
    const out = await run(f, agent);
    assert.equal(out.ok, false, String(review));
    assert.match(out.reason, /resolution review/);
  }
});

test('a delete-versus-modify conflict is not for an edit to resolve', async (t) => {
  const f = conflictRepo(t);
  git('-C', f.wt, 'rm', '-q', 'other.txt');
  git('-C', f.wt, 'commit', '-qm', 'drop other');
  commit(f.repo, 'other.txt', 'target edit\n');
  const original = git('-C', f.repo, 'rev-parse', BRANCH);
  const base = git('-C', f.repo, 'rev-parse', TARGET);
  const { agent, calls } = fakeAgent({ resolve: keepBoth });
  const out = await resolveGateConflict({ repo: f.repo, target: TARGET, branch: BRANCH, base, original }, { git: asyncGit, agent, now: Date.now });
  assert.equal(out.ok, false);
  assert.equal(calls.filter((c) => c.role === 'resolver').length, 1);
});

test('a resolution past its time bound goes back to the worker', async (t) => {
  const f = conflictRepo(t);
  const { agent } = fakeAgent({ resolve: keepBoth });
  assert.ok(GATE_CONFLICT_MAX_ROUNDS >= 1);
  let ticks = 0;
  const out = await resolveGateConflict({ repo: f.repo, target: TARGET, branch: BRANCH, base: f.base, original: f.original },
    { git: asyncGit, agent, now: () => (ticks++ === 0 ? 0 : 31 * 60_000) });
  assert.equal(out.ok, false);
  assert.match(out.reason, /passed its 30 min bound/);
});

test('parseVerdict reads only the last well-formed VERDICT line', () => {
  assert.deepEqual(parseVerdict('x\nVERDICT: {"ok": false, "why": "no"}\nVERDICT: {"ok": true, "why": " fine "}'), { ok: true, why: 'fine' });
  assert.equal(parseVerdict('VERDICT: {"ok": true, "why": "a"}\nVERDICT: broken'), null);
  assert.equal(parseVerdict(''), null);
  assert.equal(parseVerdict('VERDICT: {"ok": true, "why": "  "}'), null);
  assert.equal(parseVerdict('VERDICT: [true]'), null);
});

test('markerLineCount counts hunk openers and closers only', () => {
  assert.equal(markerLineCount('a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> branch\n'), 2);
  assert.equal(markerLineCount('title\n=======\n'), 0);
});

test('the resolver runs on the claude CLI with Edit confined to its real tree and no shell; the reviewer is read-only', async (t) => {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-edit-root-'));
  t.after(() => rmTree(real));
  const link = real + '-link';
  fs.symlinkSync(real, link);
  t.after(() => fs.rmSync(link, { force: true }));
  const seen = [];
  const agent = claudeGateAgent(async (argv, cwd) => {
    seen.push({ argv, cwd });
    return { code: 0, stdout: JSON.stringify({ result: 'done', is_error: false }) };
  });
  const resolver = await agent({ role: 'resolver', model: 'claude-opus-5-5', prompt: 'p', cwd: link, timeoutMs: 1000 });
  const reviewer = await agent({ role: 'reviewer', model: 'claude-opus-5-5', prompt: 'p', cwd: link, timeoutMs: 1000 });
  assert.deepEqual([resolver, reviewer], [{ ok: true, text: 'done' }, { ok: true, text: 'done' }]);
  const flag = (argv, name) => argv.args[argv.args.indexOf(name) + 1];
  assert.equal(flag(seen[0].argv, '--tools'), 'Read,Grep,Glob,Edit');
  assert.equal(flag(seen[0].argv, '--allowedTools'), 'Read,Grep,Glob,Edit(//' + fs.realpathSync(real).slice(1) + '/**)', 'the rule names the real path, not the symlink');
  assert.equal(flag(seen[0].argv, '--permission-mode'), 'dontAsk');
  assert.match(flag(seen[0].argv, '--disallowedTools'), /Bash/);
  assert.equal(flag(seen[0].argv, '--disallowedTools').split(',').includes('Edit'), false);
  assert.ok(flag(seen[0].argv, '--disallowedTools').split(',').includes('Write'));
  assert.equal(flag(seen[1].argv, '--tools'), 'Read,Grep,Glob');
  assert.equal(flag(seen[0].argv, '--mcp-config'), '{"mcpServers":{}}');
  assert.equal(flag(seen[1].argv, '--allowedTools'), 'Read,Grep,Glob');
  assert.equal(claudeHelperArgv({ task: 't', mode: 'read' }).args.includes('Read,Grep,Glob,Edit'), false);
  assert.throws(() => claudeHelperArgv({ task: 't', mode: 'edit' }), /editRoot/);
  assert.throws(() => claudeHelperArgv({ task: 't', mode: 'edit', editRoot: 'relative/tree' }), /editRoot/);
  assert.throws(() => claudeHelperArgv({ task: 't', mode: 'edit', editRoot: '/tmp/a,b' }), /editRoot/);
});

test('an agent whose CLI cannot start, exits non-zero or outlasts its bound is a failure, never a throw', async () => {
  const req = { role: 'resolver', model: 'm', prompt: 'p', cwd: os.tmpdir(), timeoutMs: 20 };
  const missing = await claudeGateAgent(async () => { throw new Error('spawn claude ENOENT'); })(req);
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /could not run the resolver: spawn claude ENOENT/);
  const limited = await claudeGateAgent(async () => ({ code: 1, stdout: JSON.stringify({ is_error: true, result: 'usage limit reached' }) }))(req);
  assert.equal(limited.ok, false);
  assert.match(limited.reason, /usage limit reached/);
  let aborted = false;
  const slow = await claudeGateAgent((argv, cwd, opts) => new Promise((resolve) => { opts.signal.addEventListener('abort', () => { aborted = true; resolve({ code: null, stdout: '' }); }); }))(req);
  assert.equal(slow.ok, false);
  assert.match(slow.reason, /timed out/);
  assert.equal(aborted, true);
});

test('a gate rebase that stops on unmerged paths is marked as a conflict; one that never ran is not', (t) => {
  const f = conflictRepo(t);
  const plan = { repo: f.repo, target: TARGET, branch: BRANCH, worktree: f.wt, base: f.base, candidate: f.original };
  const out = prepareQueuedCampSuite(plan);
  assert.ok('rebaseFailure' in out, JSON.stringify(out));
  assert.deepEqual(out.conflict, { files: ['app.txt'] });
  assert.equal(git('-C', f.wt, 'rev-parse', 'HEAD'), f.original, 'the abort left the worker where it was');
  fs.writeFileSync(path.join(f.wt, 'dirty.txt'), 'x');
  const dirty = prepareQueuedCampSuite(plan);
  assert.ok('rebaseFailure' in dirty);
  assert.equal('conflict' in dirty, false);
});

test('a conflict on a branch no worktree holds is marked too', (t) => {
  const f = conflictRepo(t);
  git('-C', f.repo, 'worktree', 'remove', '--force', f.wt);
  const out = prepareQueuedCampSuite({ repo: f.repo, target: TARGET, branch: BRANCH, worktree: '.', base: f.base, candidate: f.original });
  assert.ok('rebaseFailure' in out, JSON.stringify(out));
  assert.deepEqual(out.conflict, { files: ['app.txt'] }, JSON.stringify(out));
});

/** Turns rerere and its autoupdate on in the repo (as the Camp checkout has them) and records a resolution of the app.txt conflict, so a later rebase replays it and stops with nothing unmerged. */
function recordRerere(f) {
  git('-C', f.repo, 'config', 'rerere.enabled', 'true');
  git('-C', f.repo, 'config', 'rerere.autoupdate', 'true');
  const tree = path.join(f.tmp, 'rerere');
  git('-C', f.repo, 'worktree', 'add', '-q', '--detach', tree, f.original);
  spawnSync('git', ['-C', tree, 'rebase', f.base], { encoding: 'utf8' });
  put(tree, 'app.txt', 'a\nremembered\nc\n');
  git('-C', tree, 'add', 'app.txt');
  git('-C', tree, '-c', 'core.editor=true', 'rebase', '--continue');
  git('-C', f.repo, 'worktree', 'remove', '--force', tree);
}

test('a repo with rerere on still gives the gate a conflict to resolve, not a replayed resolution it cannot see', async (t) => {
  const f = conflictRepo(t);
  recordRerere(f);
  const plan = { repo: f.repo, target: TARGET, branch: BRANCH, worktree: f.wt, base: f.base, candidate: f.original };
  const out = prepareQueuedCampSuite(plan);
  assert.ok('rebaseFailure' in out, JSON.stringify(out));
  assert.deepEqual(out.conflict, { files: ['app.txt'] }, out.rebaseFailure);
  git('-C', f.repo, 'worktree', 'remove', '--force', f.wt);
  const scratch = prepareQueuedCampSuite({ ...plan, worktree: '.' });
  assert.deepEqual(scratch.conflict, { files: ['app.txt'] }, scratch.rebaseFailure);
  const { agent, calls } = fakeAgent({ resolve: keepBoth });
  const resolved = await run(f, agent);
  assert.equal(resolved.ok, true, resolved.reason);
  assert.equal(calls.filter((c) => c.role === 'resolver').length, 1);
  assert.equal(git('-C', f.repo, 'show', `${resolved.plan.candidate}:app.txt`), 'a\nbranch+target\nc');
});

test('a resolution is carried onto a moved target: its commits replay there and nothing is left behind', async (t) => {
  const f = conflictRepo(t);
  const out = await run(f, fakeAgent({ resolve: keepBoth }).agent);
  assert.deepEqual(out.notes, ['kept both']);
  commit(f.repo, 'other.txt', 'other moved\n');
  const moved = git('-C', f.repo, 'rev-parse', TARGET);
  const carried = await carryGateResolution(f.repo, moved, out.plan.resolution, { git: asyncGit, now: Date.now });
  assert.ok(carried, 'carried');
  assert.equal(carried.base, moved);
  assert.equal(carried.original, f.original);
  assert.notEqual(carried.resolved, out.plan.resolution.resolved);
  assert.deepEqual(carried.verdict, out.plan.resolution.verdict);
  assert.equal(spawnSync('git', ['-C', f.repo, 'merge-base', '--is-ancestor', moved, carried.resolved]).status, 0);
  assert.equal(git('-C', f.repo, 'show', `${carried.resolved}:app.txt`), 'a\nbranch+target\nc');
  assert.equal(git('-C', f.repo, 'show', `${carried.resolved}:other.txt`), 'other moved');
  assert.equal(git('-C', f.repo, 'rev-parse', BRANCH), f.original, 'the worker ref is unchanged');
  assert.equal(worktrees(f.repo).length, 2, 'no scratch worktree left');
});

test('a resolution that conflicts with the moved target is not carried', async (t) => {
  const f = conflictRepo(t);
  const out = await run(f, fakeAgent({ resolve: keepBoth }).agent);
  commit(f.repo, 'app.txt', 'a\ntarget again\nc\n');
  const moved = git('-C', f.repo, 'rev-parse', TARGET);
  assert.equal(await carryGateResolution(f.repo, moved, out.plan.resolution, { git: asyncGit, now: Date.now }), null);
  assert.equal(worktrees(f.repo).length, 2, 'no scratch worktree left');
});

test('a branch resolved on top of another resolved branch is told what that one kept and holds both changes', async (t) => {
  const f = conflictRepo(t);
  const wt2 = path.join(f.tmp, 'wt2');
  git('-C', f.repo, 'worktree', 'add', '-q', '-b', 'w2/fix', wt2, `${f.base}~1`);
  commit(wt2, 'app.txt', 'a\nsecond\nc\n');
  const first = await run(f, fakeAgent({ resolve: keepBoth }).agent);
  const { agent, calls } = fakeAgent({ resolve: (cwd) => { put(cwd, 'app.txt', 'a\nbranch+target+second\nc\n'); return { ok: true, text: 'kept all three' }; } });
  const second = await resolveGateConflict({ repo: f.repo, target: TARGET, branch: 'w2/fix', base: first.plan.candidate, original: git('-C', f.repo, 'rev-parse', 'w2/fix'), earlier: ['w1/fix: kept both'] }, { git: asyncGit, agent, now: Date.now });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.match(calls.find((c) => c.role === 'resolver').prompt, /already in the files and must stay:\n- w1\/fix: kept both/);
  assert.equal(second.plan.resolution.base, first.plan.candidate);
  assert.equal(spawnSync('git', ['-C', f.repo, 'merge-base', '--is-ancestor', first.plan.candidate, second.plan.candidate]).status, 0);
  assert.equal(git('-C', f.repo, 'show', `${second.plan.candidate}:app.txt`), 'a\nbranch+target+second\nc');
  assert.deepEqual(second.notes, ['kept all three']);
});
