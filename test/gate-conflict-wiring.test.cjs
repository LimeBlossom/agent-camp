'use strict';

require('../test-support/fixture-identity.cjs');

// queueCampSuite with a real conflict: the gate resolves it on a scratch copy and runs the suite on the result; when the
// resolver or reviewer fails, the done is declined exactly as it was before.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText: hiveLogText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await sleep(50);
  assert.ok(cond(), 'waitFor timed out');
}
const git = (...args) => {
  const r = spawnSync('git', args, { encoding: 'utf8' });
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
const GREEN = { ok: true, line: 'node --test test/*.test.cjs: 1 tests, 0 failed' };
const REVIEW_OK = 'VERDICT: {"ok": true, "why": "keeps both"}';

async function floor(t, { review = REVIEW_OK, resolve = (cwd) => { fs.writeFileSync(path.join(cwd, 'base.txt'), 'both\n'); return { ok: true, text: 'ok' }; }, suite = () => GREEN } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-conflict-wire-'));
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
  commit(wt, 'base.txt', 'branch\n');
  commit(repo, 'base.txt', 'target\n');
  const original = git('-C', wt, 'rev-parse', 'HEAD');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const state = { agents: [], suites: [] };
  let latest; // the newest boot: only its own queue holds the rows still in flight
  const boot = async () => {
    const hive = latest = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
    await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
    hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });
    hive.gateConflictAgent = async (request) => {
      state.agents.push(request.role);
      if (request.role === 'resolver') return resolve(request.cwd);
      return { ok: true, text: review };
    };
    hive.campSuiteRunner = async (plan) => { state.suites.push(plan); return suite(state.suites.length, plan); };
    return hive;
  };
  const hive = await boot();
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', branch: BRANCH, steps: [{ title: 'work', kind: 'code' }],
    tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [],
    createdAt: '2026-12-05T09:00:00Z', brief: 'x', notes: '', result: ''
  }]);
  const doneFile = path.join(home, 'hive', 'agents', 'w1', 'outbox', `done-${Date.now()}.json`);
  fs.writeFileSync(doneFile, JSON.stringify({
    to: 'boss', act: 'done', subject: 'c done',
    body: `Branch: ${BRANCH}\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.`
  }));
  const logText = () => { try { return hiveLogText(latest); } catch { return ''; } };
  const logged = (kind) => logText().split('\n').filter((l) => l.includes(`"kind":"${kind}"`)).map((l) => JSON.parse(l));
  const merged = () => spawnSync('git', ['-C', repo, 'cat-file', '-e', `${TARGET}:feature.txt`]).status === 0;
  return { hive, boot, state, doneFile, logText, logged, merged, repo, wt, original, home };
}

test('a real conflict is resolved at the gate: the suite runs on the resolved commits and the merge lands them', async (t) => {
  const f = await floor(t);
  f.hive.routeOnce();
  await waitFor(() => f.merged());
  assert.deepEqual(f.state.agents, ['resolver', 'reviewer']);
  assert.equal(f.state.suites.length, 1);
  assert.notEqual(f.state.suites[0].candidate, f.original);
  assert.equal(f.state.suites[0].rebasedFrom, f.original);
  assert.equal(git('-C', f.repo, 'show', `${TARGET}:base.txt`), 'both');
  assert.equal(git('-C', f.repo, 'rev-parse', TARGET), f.state.suites[0].candidate);
  assert.equal(git('-C', f.wt, 'rev-parse', 'HEAD'), f.original, 'the worker checkout is untouched');
  const resolved = f.logged('gate-conflict-resolved');
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].card, 'c');
  assert.equal(resolved[0].branch, BRANCH);
  assert.equal(resolved[0].target, TARGET);
  assert.deepEqual(resolved[0].files, ['base.txt']);
  assert.equal(typeof resolved[0].durationMs, 'number');
  assert.equal(f.logged('gate-conflict-failed').length, 0);
  const card = f.hive.cardRecord('c');
  assert.equal(card.gateResolutions.length, 1);
  assert.equal(card.gateResolutions[0].original, f.original);
  assert.equal(card.gateResolutions[0].resolved, f.state.suites[0].candidate);
  assert.deepEqual(card.gateResolutions[0].files, ['base.txt']);
  assert.match(String(card.notes), /Camp gate resolved a rebase conflict in base\.txt/);
});

test('a reviewer that says no declines the done as before: no suite, no merge, the reason in the failure', async (t) => {
  const f = await floor(t, { review: 'VERDICT: {"ok": false, "why": "drops the target line"}' });
  f.hive.routeOnce();
  await waitFor(() => f.logged('gate-conflict-failed').length === 1);
  await waitFor(() => /"kind":"suite-finished"[^\n]*"outcome":"rebase-failure"/.test(f.logText()));
  assert.equal(f.state.suites.length, 0);
  assert.equal(f.merged(), false);
  const failed = f.logged('gate-conflict-failed')[0];
  assert.equal(failed.card, 'c');
  assert.deepEqual(failed.files, ['base.txt']);
  assert.match(failed.reason, /drops the target line/);
  assert.equal(f.logged('gate-conflict-resolved').length, 0);
  assert.equal(f.hive.cardRecord('c').gateResolutions, undefined);
  assert.equal(git('-C', f.wt, 'rev-parse', 'HEAD'), f.original);
});

test('a resolver that leaves markers declines the done as before', async (t) => {
  const f = await floor(t, { resolve: () => ({ ok: true, text: 'done' }) });
  f.hive.routeOnce();
  await waitFor(() => f.logged('gate-conflict-failed').length === 1);
  assert.match(f.logged('gate-conflict-failed')[0].reason, /conflict markers/);
  assert.deepEqual(f.state.agents, ['resolver']);
  assert.equal(f.state.suites.length, 0);
  assert.equal(f.merged(), false);
});

test('a resolution recorded on the card is reused after a restart: no second agent run, same resolved commit lands', async (t) => {
  const f = await floor(t, { suite: (n) => { if (n === 1) throw new Error('suite leaked temp folders'); return GREEN; } });
  f.hive.routeOnce();
  await waitFor(() => f.hive.cardRecord('c').gateResolutions?.length === 1);
  await waitFor(() => fs.existsSync(path.join(f.home, 'hive', 'gate-holds.json')));
  const resolved = f.hive.cardRecord('c').gateResolutions[0].resolved;
  assert.equal(f.merged(), false);
  const holdsFile = path.join(f.home, 'hive', 'gate-holds.json');
  const holds = JSON.parse(fs.readFileSync(holdsFile, 'utf8'));
  for (const p of Object.keys(holds)) if (p !== '__heads') holds[p].retryAt = 0;
  for (const h of Object.values(holds.__heads ?? {})) h.retryAt = 0;
  fs.writeFileSync(holdsFile, JSON.stringify(holds));
  await f.hive.flushWrites(); // the first process's rows are on disk before the second reads them
  const again = await f.boot();
  again.routeOnce();
  await waitFor(() => f.merged());
  assert.deepEqual(f.state.agents, ['resolver', 'reviewer'], 'the second pass ran no agent');
  assert.equal(git('-C', f.repo, 'rev-parse', TARGET), resolved);
  assert.equal(f.logged('gate-conflict-resolved').filter((e) => e.reused).length, 1);
});
