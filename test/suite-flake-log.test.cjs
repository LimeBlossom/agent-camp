'use strict';

/** Both camp merge_preflight paths pass onSuiteFlake, and each flake lands in log.jsonl as a suite-flake row. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { suiteFlakeLogger, handleCampMcpCall, handleCampMcpCallAwaited } = loadTs('src/main/campTools.ts');
const { spawnSync } = require('node:child_process');

test('suiteFlakeLogger appends one suite-flake row per flake with where it ran', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-flake-log-'));
  t.after(() => rmTree(root));
  const log = suiteFlakeLogger(root, { repo: '/r', branch: 'b', target: 'main', cardId: 'task-1' });
  log({ file: 'test/a.test.cjs', test: 'not ok 1 - a' });
  log({ file: 'test/b.test.cjs', test: 'not ok 2 - b' });
  const rows = fs.readFileSync(path.join(root, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  assert.deepEqual({ ...rows[0], ts: 0 }, { ts: 0, kind: 'suite-flake', repo: '/r', branch: 'b', target: 'main', cardId: 'task-1', file: 'test/a.test.cjs', test: 'not ok 1 - a' });
  assert.equal(rows[1].file, 'test/b.test.cjs');
});

test('suiteFlakeLogger never throws when the log cannot be written', () => {
  const log = suiteFlakeLogger(path.join(os.tmpdir(), 'md-flake-log-missing', 'nope'), {});
  assert.doesNotThrow(() => log({ file: 'f', test: 't' }));
  assert.doesNotThrow(() => suiteFlakeLogger('', {})({ file: 'f', test: 't' }));
});

test('both merge_preflight call sites wire onSuiteFlake', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/campTools.ts'), 'utf8');
  const calls = src.split(/mergePreflight(?:Async)?\(\{/).slice(1).map((s) => s.slice(0, s.indexOf('});')));
  assert.equal(calls.length, 2);
  for (const c of calls) assert.match(c, /onSuiteFlake: suiteFlakeLogger\(context\.hiveRoot, args\)/);
});

const git = (...a) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
};
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const flaky = (marker) => `const fs = require('fs'); require('node:test')('flips', () => { if (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, 'x'); throw new Error('first run only'); } });`;

function rig(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-flake-e2e-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'wt'), hive = path.join(tmp, 'hive');
  fs.mkdirSync(hive);
  git('init', '-q', '-b', 'main', repo);
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'a.txt', 'a');
  put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'a');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  put(wt, 'test/flaky.test.cjs', flaky(path.join(tmp, 'marker')));
  git('-C', wt, 'add', '.'); git('-C', wt, 'commit', '-qm', 'tests');
  return { hive, args: { repo, worktree: wt, branch: 'feat', target: 'main', nodeSuite: true, cardId: 'task-flake-1' } };
}
function assertRow(hive, args) {
  const rows = fs.readFileSync(path.join(hive, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.kind === 'suite-flake');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].repo, args.repo);
  assert.equal(rows[0].branch, 'feat');
  assert.equal(rows[0].target, 'main');
  assert.equal(rows[0].cardId, 'task-flake-1');
  assert.equal(rows[0].file, 'test/flaky.test.cjs');
  assert.match(rows[0].test, /flips/);
}

test('sync merge_preflight logs a real flake to log.jsonl', (t) => {
  const { hive, args } = rig(t);
  const r = handleCampMcpCall('merge_preflight', args, { hiveRoot: hive, agentId: 'god' });
  assert.ok(!r.isError, JSON.stringify(r));
  assertRow(hive, args);
});

test('awaited merge_preflight logs a real flake to log.jsonl', async (t) => {
  const { hive, args } = rig(t);
  const r = await handleCampMcpCallAwaited('merge_preflight', args, { hiveRoot: hive, agentId: 'god' });
  assert.ok(!r.isError, JSON.stringify(r));
  assertRow(hive, args);
});

test('hive merge suite-flake rows go through suiteFlakeSeen with the merging card id', () => {
  const sites = ['hiveMerge.ts', 'hiveAutoMerge.ts'].flatMap((f) => fs.readFileSync(path.join(__dirname, '..', 'src/main', f), 'utf8').match(/onSuiteFlake: \(flake\) => [^\n]*?suiteFlakeSeen\([^()\n]*\)/g) || []);
  assert.equal(sites.length, 2);
  for (const s of sites) assert.match(s, /this\.suiteFlakeSeen\((meta|initial)\??\.cardId \?\? null, flake, plan\)/);
});
