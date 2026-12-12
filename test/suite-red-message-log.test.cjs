'use strict';

// Card task-20261209005239-lo7y0x: a declined suite red keeps node's assertion message so a flake is diagnosable from the log.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { runCampMergeSuite, clearBaselineRuns, REPORTER, parseRun, SUITE_RED_MESSAGE_MAX } = loadTs('src/main/campMergeSuite.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

test('a regression result carries the assertion message beside the label', async () => {
  clearBaselineRuns();
  const failure = { key: JSON.stringify(['test/a.test.cjs', ['case']]), label: 'test/a.test.cjs: case', comparable: true, mustPass: false, message: 'expected blocked, got idle' };
  const runSnapshot = async (_repo, head) => head === 'cand' ? { tests: 2, failed: 1, failures: [failure] } : { tests: 2, failed: 0, failures: [] };
  const result = await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, { runSnapshot });
  assert.equal(result.ok, false);
  assert.deepEqual(result.messages, [{ label: 'test/a.test.cjs: case', message: 'expected blocked, got idle' }]);
});

test('a failure with no message adds no empty entry', async () => {
  clearBaselineRuns();
  const failure = { key: JSON.stringify(['test/x.test.cjs', ['x']]), label: 'x', comparable: true, mustPass: false };
  const runSnapshot = async (_repo, head) => head === 'cand' ? { tests: 1, failed: 1, failures: [failure] } : { tests: 1, failed: 0, failures: [] };
  const result = await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, { runSnapshot });
  assert.deepEqual(result.messages, []);
});


// The reporter node runs for the gate, the parse of its events and the truncation, against a real failing run.
test('the reporter hands the thrown error\'s message (the assertion text, cut at the cap) through parseRun', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-red-msg-'));
  t.after(() => rmTree(dir));
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'test', 'a.test.cjs'), `
    const test = require('node:test');
    const assert = require('node:assert/strict');
    test('plain', () => { assert.equal('blocked', 'idle'); });
    test('long', () => { throw new Error('the long failure ' + 'x'.repeat(2000)); });
    test('passes', () => {});
  `);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ['--test', `--test-reporter=${REPORTER}`, 'test/a.test.cjs'], { cwd: dir, encoding: 'utf8', env });
  assert.equal(run.status, 1, run.stderr);
  const parsed = parseRun(dir, run.stdout, run.status);
  assert.equal(parsed.failed, 2);
  const by = Object.fromEntries(parsed.failures.map((f) => [f.label.split(': ').pop(), f]));
  assert.match(by.plain.message, /blocked/);
  assert.match(by.plain.message, /idle/);
  assert.match(by.long.message, /^the long failure x+$/);
  assert.equal(by.long.message.length, SUITE_RED_MESSAGE_MAX, 'cut at the cap');
});

async function suiteFloor(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-red-log-'));
  t.after(() => rmTree(tmp));
  const git = (...args) => { const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); git('-C', dir, 'add', rel); git('-C', dir, 'commit', '-qm', rel); };
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', 'lime/local', repo);
  put(repo, 'base.txt', 'base\n');
  put(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  git('-C', repo, 'branch', 'w1/feature');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', wt, 'w1/feature');
  put(wt, 'feature.txt', 'feature\n');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', branch: 'w1/feature', steps: [{ title: 'work', kind: 'code' }],
    tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [], createdAt: '2026-12-05T09:00:00Z', brief: 'x', notes: '', result: '' }]);
  const sendDone = () => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', `done-${Date.now()}.json`), JSON.stringify({ to: 'boss', act: 'done', subject: 'c done',
      body: 'Branch: w1/feature\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.' }));
    hive.routeOnce();
  };
  const logRows = () => { try { return fs.readFileSync(path.join(home, 'hive', 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return { hive, sendDone, logRows };
}

test('the suite-finished log row carries the red messages when the gate declines a red', async (t) => {
  const f = await suiteFloor(t);
  const messages = [{ label: 'test/a.test.cjs: case', message: 'expected blocked, got idle' }];
  f.hive.campSuiteRunner = async () => ({ ok: false, reason: 'Full Camp suite found regressions', failing: ['test/a.test.cjs: case'], messages });
  f.sendDone();
  const end = Date.now() + 60_000;
  while (Date.now() < end && !f.logRows().some((r) => r.kind === 'suite-finished')) await new Promise((r) => setTimeout(r, 50));
  const row = f.logRows().find((r) => r.kind === 'suite-finished');
  assert.ok(row, 'a suite-finished row was logged');
  assert.equal(row.outcome, 'ran');
  assert.deepEqual(row.red, messages);
});

test('a green suite logs no red field', async (t) => {
  const f = await suiteFloor(t);
  f.hive.campSuiteRunner = async () => ({ ok: true, line: '# tests 1\n# pass 1\n# fail 0' });
  f.sendDone();
  const end = Date.now() + 60_000;
  while (Date.now() < end && !f.logRows().some((r) => r.kind === 'suite-finished')) await new Promise((r) => setTimeout(r, 50));
  const row = f.logRows().find((r) => r.kind === 'suite-finished');
  assert.ok(row);
  assert.equal('red' in row, false);
});
