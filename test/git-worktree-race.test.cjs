'use strict';

// git fetch scans every ref, and a concurrent `git worktree add` in the same repo shows it a half-written worktrees/<name>/HEAD.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { runThroughWorktreeRace } = loadTs('src/main/gitWorktreeRace.ts');

const raced = { status: 128, stdout: '', stderr: 'error: ../wt did not send all necessary objects\nfatal: bad object worktrees/snapshot/HEAD\n' };
const ok = { status: 0, stdout: '', stderr: '' };

test('a fetch that hit a half-written worktree HEAD runs again and returns the clean result', () => {
  const results = [raced, raced, ok];
  const pauses = [];
  const out = runThroughWorktreeRace(() => results.shift(), (ms) => pauses.push(ms));
  assert.equal(out, ok);
  assert.equal(pauses.length, 2);
});

test('any other failure is returned at once, unrun a second time', () => {
  let runs = 0;
  const bad = { status: 128, stdout: '', stderr: "fatal: couldn't find remote ref refs/heads/gone" };
  const out = runThroughWorktreeRace(() => { runs += 1; return bad; }, () => { throw new Error('must not wait'); });
  assert.equal(out, bad);
  assert.equal(runs, 1);
});

test('a worktree HEAD that stays unreadable fails after a bounded number of runs', () => {
  let runs = 0;
  const out = runThroughWorktreeRace(() => { runs += 1; return raced; }, () => {});
  assert.equal(out.status, 128);
  assert.ok(runs > 1 && runs <= 8, `ran ${runs} times`);
});
