'use strict';

// Card 2217: the base check passes the testsReady kind through to redOnBaseDeps.run, so a test-fix testsReady
// runs the test-fix check (the gate's rebase once dropped this when checkRedOnBase moved to hiveAutoMerge.ts).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function runsFor(t, extra) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-test-fix-wiring-'));
  t.after(() => rmTree(home));
  const wt = path.join(home, 'wt');
  const git = (...args) => execFileSync('git', ['-C', wt, ...args], { encoding: 'utf8' }).trim();
  fs.mkdirSync(wt, { recursive: true });
  git('init', '-q', '-b', 'w');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'x');
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@e.x', 'commit', '-qm', 'work');
  const head = git('rev-parse', 'HEAD');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Creed', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'c1', title: 'Fix c1', assignee: 'worker-1', status: 'doing', dependsOn: [], createdAt: '2026-12-06T00:00:00Z' }]);
  const calls = [];
  hive.setRedOnBaseDeps({ run: async (...args) => { calls.push(args); return null; }, deadlineMs: 2000 });
  const msg = { to: 'harness', act: 'task-patch', body: { id: 'c1', testsReady: { branch: 'w', worktree: wt, head, then: 'implement', uncovered: [], ...extra } } };
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'worker-1', 'outbox', 'p.json'), JSON.stringify(msg), 'utf8');
  hive.routeOnce();
  await hive.redOnBaseSettled();
  return calls;
}

test('a test-fix testsReady reaches the base check with its kind', async (t) => {
  const calls = await runsFor(t, { kind: 'test-fix', evidence: 'mutated src/v.cjs: not ok 1 - v' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2], 'c1');
  assert.equal(calls[0][3], 'test-fix');
});

test('an ordinary testsReady reaches the base check with no kind', async (t) => {
  const calls = await runsFor(t, {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0][3], undefined);
});
