'use strict';

require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { CampBuildQueue } = loadTs('src/main/campBuildQueue.ts');
const { maintenanceReasons } = loadTs('src/main/restartPending.ts');
const SETTLE = 1000;

function git(repo, ...args) { return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim(); }

function fixture(t, packageTip) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-autobuild-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'lime/local');
  git(repo, 'commit', '--allow-empty', '-m', 'one');
  const installDir = path.join(root, 'install');
  fs.mkdirSync(installDir);
  const events = [];
  const queue = new CampBuildQueue({ repo, installDir, settleMs: SETTLE, packageTip, log: (e) => events.push(e), mailBoss: () => {} });
  return { repo, queue, events, tip: () => git(repo, 'rev-parse', 'refs/heads/lime/local') };
}

test('a build that finishes leaves isBuilding false', async (t) => {
  const f = fixture(t, async (sha) => '/x/' + sha);
  await f.queue.poll(0);
  await f.queue.poll(SETTLE + 1);
  assert.equal(f.events.at(-1).kind, 'build-done');
  assert.equal(f.queue.isBuilding(), false);
  assert.equal(f.queue.status(SETTLE + 2).state, 'idle');
});

test('a build that throws leaves isBuilding false', async (t) => {
  const f = fixture(t, async () => { throw new Error('boom'); });
  await f.queue.poll(0);
  await f.queue.poll(SETTLE + 1);
  assert.equal(f.events.at(-1).kind, 'build-error');
  assert.equal(f.queue.isBuilding(), false);
});

test('a tip still settling is queued, not in progress', async (t) => {
  const f = fixture(t, async (sha) => '/x/' + sha);
  await f.queue.poll(0);
  assert.equal(f.queue.isBuilding(), false);
  const s = f.queue.status(400);
  assert.equal(s.state, 'queued');
  assert.equal(s.sha, f.tip());
  assert.equal(s.ageMs, 400);
});

test('only the packaging step counts as building, and status names its sha and age', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let started;
  const entered = new Promise((r) => { started = r; });
  const f = fixture(t, async () => { started(); await gate; return '/x'; });
  await f.queue.poll(0);
  const running = f.queue.poll(SETTLE + 1);
  await entered;
  assert.equal(f.queue.isBuilding(), true);
  const s = f.queue.status(SETTLE + 501);
  assert.equal(s.state, 'building');
  assert.equal(s.sha, f.tip());
  assert.equal(s.ageMs, 500);
  release();
  await running;
  assert.equal(f.queue.isBuilding(), false);
});

test('the restart refusal names the sha and age of the build', () => {
  const [reason] = maintenanceReasons({ mergesBy: [], autobuild: 'queue', autobuildDetail: 'abcdef12 building for 90s', spawning: [], wrapUp: false });
  assert.match(reason, /abcdef12 building for 90s/);
});
