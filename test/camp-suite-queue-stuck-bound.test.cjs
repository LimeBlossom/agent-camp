'use strict';

// Card task-20261207233017-2335: a Camp suite queued behind a stuck job must not hold the worker's done forever.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
const { raceDeadline, execInGroup } = loadTs('src/main/jobDeadline.ts');
const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 120_000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await sleep(50);
  assert.ok(cond(), 'waitFor timed out');
}
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

async function floor(t, runReview) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-suite-stuck-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  git('-C', repo, 'branch', BRANCH);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', wt, BRANCH);
  commit(wt, 'feature.txt', 'feature\n');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });
  if (runReview) {
    const reviewer = new MergeReviewer({
      repos: () => [repo], enabled: () => true, now: () => Date.parse('2026-12-05T10:00:00Z'),
      git: (cwd, args) => git('-C', cwd, ...args), runReview, notifyBoss: () => {}, postResult: () => {},
      verdicts: () => ({}), publishFindings: () => {}, log: () => {}, loadState: () => ({}), saveState: () => {}
    });
    hive.setMergeReviewer?.(reviewer);
  }
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', branch: BRANCH, steps: [{ title: 'work', kind: 'code' }],
    tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [],
    createdAt: '2026-12-05T09:00:00Z', brief: 'x', notes: '', result: ''
  }]);
  const done = () => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', `done-${Date.now()}.json`), JSON.stringify({
      to: 'boss', act: 'done', subject: 'c done',
      body: `Branch: ${BRANCH}\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.`
    }));
    hive.routeOnce();
  };
  const bossMail = () => hive.inbox('god-1').filter((m) => m.from === 'w1');
  const logText = () => { try { return fs.readFileSync(path.join(home, 'hive', 'log.jsonl'), 'utf8'); } catch { return ''; } };
  return { hive, done, bossMail, logText, repo };
}


test('raceDeadline settles a hung job with a timed-out error naming the job', async () => {
  assert.equal(await raceDeadline(Promise.resolve(7), 1000, 'job'), 7);
  await assert.rejects(raceDeadline(new Promise(() => {}), 100, 'merge review'), /merge review timed out after/);
});

test('execInGroup kills the whole process group at the timeout, even a grandchild holding stdout', async () => {
  const started = Date.now();
  await assert.rejects(execInGroup('sh', ['-c', 'sleep 30 & echo $! ; wait'], { timeoutMs: 300 }), (e) => e.killed === true && e.code === undefined);
  assert.ok(Date.now() - started < 5000, 'settled soon after the timeout, not when the grandchild exits');
});

test('execInGroup returns stdout on success and the exit code on failure', async () => {
  const ok = await execInGroup('sh', ['-c', 'echo hi'], { timeoutMs: 5000 });
  assert.equal(ok.stdout.trim(), 'hi');
  await assert.rejects(execInGroup('sh', ['-c', 'echo out; exit 1'], { timeoutMs: 5000 }), (e) => e.code === 1 && /out/.test(e.stdout));
});

test('a hung merge review times out, goes to the Boss as a timeout (not untested) and frees the queue', async (t) => {
  const f = await floor(t, () => new Promise(() => {}));
  f.hive.campSuiteJobBoundMs = 500;
  const before = git('-C', f.repo, 'rev-parse', 'HEAD');
  f.done();
  await waitFor(() => f.hive.inbox('god-1').some((m) => /timed out after/.test(`${m.subject} ${m.body}`)), 100_000);
  const mail = f.hive.inbox('god-1').find((m) => /timed out after/.test(`${m.subject} ${m.body}`));
  assert.doesNotMatch(`${mail.subject} ${mail.body}`, /UNTESTED/);
  assert.equal(git('-C', f.repo, 'rev-parse', 'HEAD'), before, 'nothing merged');
  let later = false;
  await Promise.race([f.hive.campSuiteQueue.then(() => { later = true; }), new Promise((r) => { setTimeout(r, 5000).unref(); })]);
  assert.equal(later, true, 'the queue settled so the next job can run');
  await waitFor(() => /"suite-finished"[^\n]*"timeout"/.test(f.logText()), 10_000);
});

test('a merge review that finishes after its timeout does not merge the branch the Boss now holds', async (t) => {
  const clean = 'REVIEW_BEGIN\nNo defects found.\nREVIEW_END\n';
  // The review answers only once the test lets it, after the bound has passed.
  let answer;
  const answered = new Promise((resolve) => { answer = resolve; });
  const f = await floor(t, () => answered.then(() => ({ ok: true, stdout: clean })));
  f.hive.campSuiteJobBoundMs = 300;
  const before = git('-C', f.repo, 'rev-parse', 'HEAD');
  f.done();
  await waitFor(() => f.hive.inbox('god-1').some((m) => /timed out after/.test(`${m.subject} ${m.body}`)), 100_000);
  answer();
  await sleep(1000);
  assert.equal(git('-C', f.repo, 'rev-parse', 'HEAD'), before, 'the abandoned review did not merge');
});

test('a queued suite logs suite-started and suite-finished with duration and outcome', async (t) => {
  const f = await floor(t);
  f.done();
  await waitFor(() => /"suite-finished"/.test(f.logText()));
  const text = f.logText();
  assert.match(text, /"suite-started"/);
  const line = text.split('\n').find((l) => l.includes('"suite-finished"'));
  const e = JSON.parse(line);
  assert.equal(e.branch, BRANCH);
  assert.equal(typeof e.durationMs, 'number');
  assert.ok(e.outcome);
  assert.doesNotMatch(text, /suite-queue-stuck/);
});
