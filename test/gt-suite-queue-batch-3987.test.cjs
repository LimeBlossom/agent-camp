'use strict';

// Card task-20261211014931-3987 (integration residue of gt-suite-queue-3987): real git for the batch candidate and the disk.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const BASE = 'b'.repeat(40);
const TIP = 'c'.repeat(40);

// Review send-back 1, item 1: queued WWR dones for one target share one gate on the combined candidate, and only a
// red gate bisects. Real git: the batch candidate is a merge the queue builds itself.
const { spawnSync } = require('node:child_process');
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

function batchFloor(t, branches, redFile) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gt-batch-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks: [] }));
  const repo = path.join(home, 'wwr');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  const commit = (name) => { fs.writeFileSync(path.join(repo, name), name + '\n'); git(repo, 'add', name); git(repo, 'commit', '-qm', name); };
  commit('base.txt');
  for (const branch of branches) {
    git(repo, 'checkout', '-q', '-b', branch, 'master');
    commit(`${branch.replace('/', '-')}.txt`);
  }
  git(repo, 'checkout', '-q', 'master');
  const hive = new HiveManager(() => home);
  hive.setFfMergeDeps({ repos: { Camp: home, GT: repo } });
  const gates = [];
  hive.gtSuiteRunner = async (plan) => {
    const files = git(repo, 'ls-tree', '--name-only', plan.candidate).split('\n');
    gates.push(files.filter((f) => f !== 'base.txt').sort());
    return redFile && files.includes(redFile)
      ? { ok: false, reason: `WWR gate found regressions:\n- EditMode: Broken.By.${redFile}`, failing: [`EditMode: Broken.By.${redFile}`] }
      : { ok: true, line: 'wwr green' };
  };
  const results = {};
  const base = git(repo, 'rev-parse', 'master');
  for (const branch of branches) {
    const plan = { repo, kind: 'GT', target: 'master', branch, worktree: '.', base, candidate: git(repo, 'rev-parse', branch) };
    hive.queueCampSuite(plan, () => true, (evidence) => {
      results[branch] = evidence;
      // What the merge does next: a green done lands on the target before the next job reads it.
      if (evidence.result?.ok) git(repo, 'update-ref', 'refs/heads/master', evidence.candidate);
    });
  }
  return { hive, repo, gates, results };
}

test('two queued WWR dones run one gate on the combined candidate', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/b']);
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.gates, [['w-a.txt', 'w-b.txt']], 'one gate, on both dones together');
  assert.equal(f.results['w/a'].result?.ok, true, JSON.stringify(f.results));
  assert.equal(f.results['w/b'].result?.ok, true, JSON.stringify(f.results));
  assert.match(f.results['w/b'].result.line, /one gate on 2 queued dones/);
  assert.deepEqual(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n').sort(), ['base.txt', 'w-a.txt', 'w-b.txt']);
});

test('a red batch bisects: the done that broke it is declined with its failing names, the rest land', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/b', 'w/c'], 'w-b.txt');
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.gates[0], ['w-a.txt', 'w-b.txt', 'w-c.txt'], 'the first gate runs on the whole batch');
  assert.equal(f.results['w/a'].result?.ok, true, JSON.stringify(f.results));
  assert.equal(f.results['w/c'].result?.ok, true, JSON.stringify(f.results));
  assert.equal(f.results['w/b'].result?.ok, false, JSON.stringify(f.results));
  assert.deepEqual(f.results['w/b'].result.failing, ['EditMode: Broken.By.w-b.txt']);
  assert.ok(f.gates.every((g) => g.length > 1 || g[0] === 'w-a.txt'), `no done after the first was gated alone: ${JSON.stringify(f.gates)}`);
  assert.ok(f.gates.length <= 4, `the bisect reuses its verdicts, no gate per done: ${JSON.stringify(f.gates)}`);
  assert.deepEqual(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n').sort(), ['base.txt', 'w-a.txt', 'w-c.txt']);
});

