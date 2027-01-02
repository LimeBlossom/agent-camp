'use strict';

// Shared fixture for the 1485 size-skip tests (test/size-skip-routing-1485*.test.cjs), split to stay under the gate's 120s file cap.
// Card 1485: a done whose diff is small (at most 30 changed lines in at most 2 files, no new files, scoped suite
// green) merges with no Code Reviewer card. The skip is measured per done, never stored on the card; it lives
// in Hive.skippedDones (read through skippedDoneOf) until the merge closes or a revoke drops it.
//
// Seams this file needs from the implementation:
//   hive.skippedDoneOf(cardId) -> { head, by } | undefined
//   hive.skippedDones: Map<cardId, { head, by }>
//   hive.setSizeSkipDeps({ read(kind: 'merge-base' | 'diff', run: () => string | undefined), afterMeasure(cardId, head) })
//     read wraps each git read of the measure (return undefined = a failed read); afterMeasure runs after the
//     reads answer and before the apply revalidation.
//   log kinds review-skipped-small {id, head, lines, files} and review-skip-revoked {id, head, reason}.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');
const { logText } = require('./hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { owedFindings } = loadTs('src/main/reviewVerdicts.ts');
Object.assign(process.env, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' });

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const ID = 'task-20261213022421-sz1485';
const REVIEWER = 'sprig';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'fixture' };
const CLEAN = { ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] };
const GREEN = async () => ({ ok: true, line: '# tests 1\n# pass 1\n# fail 0' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};
const BASE_TEXT = Array.from({ length: 40 }, (_, i) => 'line ' + i).join('\n') + '\n';
const CARD = {
  id: ID, title: 'Small change', assignee: 'w1', status: 'doing', project: 'PokeCamp', branch: BRANCH, kind: 'code',
  steps: [{ title: 'work', kind: 'code' }], tokens: TOKENS, coverage: [{ step: 1, evidence: 'test/ok.test.cjs passes' }],
  dependsOn: [], createdAt: '2026-12-12T09:00:00Z', description: 'Work:\n1. Extend src/feature.txt', brief: 'x', notes: '', result: ''
};
const DONE_BODY = 'Branch: ' + BRANCH + '\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text, net: same because only feature text changed.';

// Card changes the size skip must notice: each makes a 5-line done reviewed.
const CHANGES = {
  escalation: { escalation: { reason: 'too hard for this tier', at: '2026-12-12T10:00:00Z' } },
  'send-back': (f) => ({ sentBackHead: { head: f.base, at: '2026-12-12T00:00:00Z', by: 'god' } }),
  'owed findings': { mergeReview: { findings: owedFindings([{ id: 'abc#1', text: 'src/feature.txt:41 crashes on an empty line' }]) } },
  'review.by': { review: { by: REVIEWER, requestedAt: '2026-12-12T10:00:00Z' } },
  reassignment: { assignee: 'w2' },
  'Lime approval': { approvalRequired: true },
  'net higher': { netHigherHeld: true }
};
const changeOf = (f, name) => (typeof CHANGES[name] === 'function' ? CHANGES[name](f) : CHANGES[name]);

async function floor(t, { card = {}, noBranch = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-sizeskip-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  const write = (dir, rel, text) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
    git('-C', dir, 'add', rel);
    git('-C', dir, 'commit', '-qm', rel);
  };
  git('init', '-q', '-b', TARGET, repo);
  write(repo, 'src/feature.txt', BASE_TEXT);
  write(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  git('-C', repo, 'branch', BRANCH);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', wt, BRANCH);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const state = { rev: CLEAN, gate: null, release: null, suite: GREEN, reviewCalls: [], reads: [], failRead: null, afterMeasure: null };
  // A merge review a test left held keeps the test process alive: release it when the test ends.
  t.after(() => { if (state.gate && state.release) state.release(); });
  const open = async () => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
    fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo: null }]));
    await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
    await hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: home });
    await hive.ensureAgent({ id: REVIEWER, name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
    hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });
    hive.setApprovedMergeDeps({ scratchRoot: scratch, cleanup: () => false });
    hive.setMergeReviewer({
      reviewBranch: async (req) => {
        state.reviewCalls.push(req);
        if (state.gate) await state.gate;
        return typeof state.rev === 'function' ? state.rev(req) : state.rev;
      }
    });
    hive.campSuiteRunner = async (...a) => state.suite(...a);
    hive.postMergeCloseout = () => ({ ok: true });
    if (typeof hive.setSizeSkipDeps === 'function') {
      hive.setSizeSkipDeps({
        read: (kind, run) => { state.reads.push(kind); return state.failRead === kind ? undefined : run(); },
        afterMeasure: (cardId, head) => { if (state.afterMeasure) state.afterMeasure(cardId, head); }
      });
    }
    return hive;
  };
  const f = { tmp, repo, wt, home, state, open };
  f.hive = await open();
  f.hive.writeTasks([{ ...CARD, ...(noBranch ? { branch: undefined } : {}), ...card }]);
  const root = () => path.join(home, 'hive');
  f.restart = async () => { f.hive = await open(); };
  f.done = (body = noBranch ? 'node --test test/ok.test.cjs: 1 passed, 0 failed' : DONE_BODY) => {
    const dir = path.join(root(), 'agents', 'w1', 'outbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'm-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.json'),
      JSON.stringify({ to: 'boss', act: 'done', subject: ID + ' done', cardId: ID, body }));
    f.hive.routeOnce();
  };
  // Appends n lines to src/feature.txt on the branch: a numstat of n added, 0 deleted, 1 file.
  let added = 0;
  f.work = (n) => {
    const now = fs.readFileSync(path.join(wt, 'src/feature.txt'), 'utf8');
    const more = Array.from({ length: n }, () => 'added ' + (added++)).join('\n') + '\n';
    write(wt, 'src/feature.txt', now + more);
    return f.head();
  };
  f.head = () => git('-C', wt, 'rev-parse', 'HEAD');
  f.tip = () => git('-C', repo, 'rev-parse', TARGET);
  f.base = f.tip();
  f.landed = (head) => spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', head, TARGET]).status === 0;
  f.ledger = () => f.hive.readLedger();
  f.card = () => f.ledger().find((c) => c.id === ID);
  f.patch = (fields) => f.hive.patchTask(ID, fields);
  f.reviewCards = () => f.ledger().filter((c) => c && c.kind === 'review' && c.reviewOf && c.reviewOf.card === ID);
  f.openReview = () => f.reviewCards().find((c) => c.status !== 'done');
  f.skipped = () => (typeof f.hive.skippedDoneOf === 'function' ? f.hive.skippedDoneOf(ID) : 'skippedDoneOf missing');
  f.logRows = () => {
    try { return logText(f.hive).split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  };
  f.flush = async () => { if (f.hive.appends && typeof f.hive.appends.flush === 'function') await f.hive.appends.flush(); };
  f.skipLogs = () => f.logRows().filter((r) => r.kind === 'review-skipped-small' && r.id === ID);
  f.revokes = () => f.logRows().filter((r) => r.kind === 'review-skip-revoked' && r.id === ID);
  f.diffReads = () => f.state.reads.filter((k) => k === 'diff').length;
  // No wall-clock deadline: a condition that never comes is bounded by the runner's per-test timeout.
  f.waitFor = async (cond) => {
    let nudge = Date.now();
    for (;;) {
      await f.flush();
      if (cond()) return;
      if (Date.now() - nudge > 1000) { nudge = Date.now(); f.hive.routeOnce(); }
      await sleep(50);
    }
  };
  // Drains pending routes and appends: the negative-wait replacement for a fixed sleep.
  f.settle = async () => {
    for (let i = 0; i < 5; i++) { f.hive.routeOnce(); await f.flush(); await new Promise((r) => setImmediate(r)); }
  };
  // Holds the merge review (after the skip is applied and the suite ran) until release(rev).
  f.holdReview = () => {
    state.gate = new Promise((r) => { state.release = (rev = CLEAN) => { state.rev = rev; state.gate = null; r(); }; });
  };
  // Holds the Camp suite (after the skip is applied, before the evidence re-entry) until release().
  f.holdSuite = () => {
    let open;
    const gate = new Promise((r) => { open = r; });
    const was = state.suite;
    state.suite = async (...a) => { await gate; return was(...a); };
    return () => { state.suite = was; open(); };
  };
  // A 5-line skip at head A whose merge review is held, so the skippedDone entry stays live.
  f.skipAt = async (n = 5) => {
    const head = f.work(n);
    f.holdReview();
    f.done();
    await f.waitFor(() => { const s = f.skipped(); return s && s.head === head && state.reviewCalls.length > 0; }, 'the skip at ' + head.slice(0, 7));
    return head;
  };
  // Lands head on the target by a route other than this done's merge, then records it as the harness does.
  f.landElsewhere = (head) => {
    git('-C', repo, 'update-ref', 'refs/heads/' + TARGET, head);
    f.hive.recordAutoMergeSuccess('w1', 'god-1', { repo, branch: BRANCH, head, target: TARGET, cardId: ID }, false);
  };
  return f;
}

const notSkippedLogAt = (f, head) => f.skipLogs().filter((r) => r.head === head).length === 0;

module.exports = { assert, fs, os, path, spawnSync, HiveManager, owedFindings, TARGET, BRANCH, ID, REVIEWER, TOKENS, CLEAN, GREEN, sleep, git, BASE_TEXT, CARD, DONE_BODY, CHANGES, changeOf, floor, notSkippedLogAt, rmTree, loadTs };
