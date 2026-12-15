'use strict';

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

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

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
  'send-back': (f) => ({ sentBackHead: f.base }),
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
    try { return fs.readFileSync(path.join(root(), 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  };
  f.flush = async () => { if (f.hive.appends && typeof f.hive.appends.flush === 'function') await f.hive.appends.flush(); };
  f.skipLogs = () => f.logRows().filter((r) => r.kind === 'review-skipped-small' && r.id === ID);
  f.revokes = () => f.logRows().filter((r) => r.kind === 'review-skip-revoked' && r.id === ID);
  f.diffReads = () => f.state.reads.filter((k) => k === 'diff').length;
  f.waitFor = async (cond, what, ms = 30_000) => {
    const end = Date.now() + ms;
    let nudge = Date.now();
    for (;;) {
      await f.flush();
      if (cond()) return;
      if (Date.now() > end) break;
      if (Date.now() - nudge > 1000) { nudge = Date.now(); f.hive.routeOnce(); }
      await sleep(50);
    }
    assert.fail('timed out waiting for ' + what);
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

// ---- the skip ----

test('a 5-line done opens no review card and logs review-skipped-small {lines:5, files:1}', async (t) => {
  const f = await floor(t);
  const head = f.work(5);
  f.done();
  await f.waitFor(() => f.landed(head) && f.card().status === 'done', 'the merge and close');
  assert.equal(f.reviewCards().length, 0);
  const rows = f.skipLogs();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].head, head);
  assert.equal(rows[0].lines, 5);
  assert.equal(rows[0].files, 1);
});

test('a skipped 5-line done merges and closes from paperwork with no review card and skippedDoneOf(card) is undefined after close', async (t) => {
  const f = await floor(t);
  const head = f.work(5);
  f.done();
  await f.waitFor(() => f.landed(head) && f.card().status === 'done', 'the merge and close');
  assert.match(String(f.card().result), /Closed by the harness/);
  assert.equal(f.reviewCards().length, 0);
  assert.equal(f.skipped(), undefined);
});

test('a 31-line done opens a review card', async (t) => {
  const f = await floor(t);
  f.work(31);
  f.done();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.equal(f.skipLogs().length, 0);
});

// ---- refused measures ----

test('a done whose diff read fails after a skip at an older head opens a review card and skippedDoneOf(card) is undefined; a done whose merge-base read fails opens a review card and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t);
  const a = await f.skipAt();
  const b = f.work(2);
  f.state.failRead = 'diff';
  const reads = f.diffReads();
  f.done();
  await f.waitFor(() => f.diffReads() > reads && f.skipped() === undefined, 'the failed measure at ' + b.slice(0, 7));
  f.state.release();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.ok(notSkippedLogAt(f, b));
  assert.equal(f.skipped(), undefined);
  assert.notEqual(a, b);

  const g = await floor(t);
  g.state.failRead = 'merge-base';
  g.work(5);
  g.done();
  await g.waitFor(() => !!g.openReview(), 'the review card after a failed merge-base');
  assert.equal(g.skipLogs().length, 0);
  assert.equal(g.skipped(), undefined);
});

test('an escalated 5-line done opens a review card', async (t) => {
  const f = await floor(t, { card: changeOf(null, 'escalation') });
  f.work(5);
  f.done();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.equal(f.skipLogs().length, 0);
});

async function refusedByCard(t, name) {
  const f = await floor(t);
  f.patch(changeOf(f, name));
  f.work(5);
  f.done();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.equal(f.skipLogs().length, 0);
}

test('a 5-line done on a card with sentBackHead opens a review card', (t) => refusedByCard(t, 'send-back'));
test('a 5-line done on a card with owed findings opens a review card', (t) => refusedByCard(t, 'owed findings'));
test('a 5-line done on a card with review.by opens a review card', (t) => refusedByCard(t, 'review.by'));
test('a 5-line done on a card needing Lime approval opens a review card', (t) => refusedByCard(t, 'Lime approval'));
test('a 5-line done on a card with netHigherHeld opens a review card', (t) => refusedByCard(t, 'net higher'));

// ---- revalidate at apply ----

test('a done whose branch head moves between measure and apply, after a skip at an older head, opens a review card and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t);
  await f.skipAt();
  const b = f.work(2);
  let moved = null;
  f.state.afterMeasure = (id, head) => { if (head === b && !moved) moved = f.work(1); };
  f.done();
  await f.waitFor(() => !!moved && f.skipped() === undefined, 'the apply after the head moved');
  f.state.release();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.ok(notSkippedLogAt(f, b) && notSkippedLogAt(f, moved));
  assert.equal(f.skipped(), undefined);
});

test('a done whose card is escalated between measure and apply, after a skip at an older head, opens a review card and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t);
  await f.skipAt();
  const b = f.work(2);
  let hit = false;
  f.state.afterMeasure = (id, head) => { if (head === b && !hit) { hit = true; f.patch(changeOf(f, 'escalation')); } };
  f.done();
  await f.waitFor(() => hit && f.skipped() === undefined, 'the apply after the escalation');
  f.state.release();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.ok(notSkippedLogAt(f, b));
  assert.equal(f.skipped(), undefined);
});

test('a done whose card is closed between measure and apply, after a skip at an older head, logs no review-skipped-small and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t);
  await f.skipAt();
  const b = f.work(2);
  let hit = false;
  f.state.afterMeasure = (id, head) => { if (head === b && !hit) { hit = true; f.patch({ status: 'done', result: 'closed by the Boss' }); } };
  f.done();
  await f.waitFor(() => hit && f.skipped() === undefined, 'the apply after the close');
  await sleep(500);
  assert.ok(notSkippedLogAt(f, b));
  assert.equal(f.skipped(), undefined);
});

test('after a 5-line skip at head A, a done at head B whose card is reassigned between measure and apply logs no review-skipped-small, opens a review card and skippedDoneOf(card) is undefined, and head A landing later opens a review card', async (t) => {
  const f = await floor(t);
  const a = await f.skipAt();
  const b = f.work(2);
  let hit = false;
  f.state.afterMeasure = (id, head) => { if (head === b && !hit) { hit = true; f.patch({ assignee: 'w2' }); } };
  f.done();
  await f.waitFor(() => hit && f.skipped() === undefined, 'the apply after the reassignment');
  assert.ok(notSkippedLogAt(f, b));
  f.landElsewhere(a);
  await f.waitFor(() => !!f.openReview(), 'the review card after head A landed');
  assert.notEqual(f.card().status, 'done', 'head A landing does not close the card');
  assert.equal(f.skipped(), undefined);
});

// ---- repeat dones, restarts, new heads ----

test('a second done at the same head runs the git reads again and opens no review card', async (t) => {
  const f = await floor(t);
  const a = await f.skipAt();
  const reads = f.diffReads();
  f.done();
  await f.waitFor(() => f.diffReads() > reads, 'the second measure');
  f.state.release();
  await f.waitFor(() => f.landed(a) && f.card().status === 'done', 'the merge and close');
  assert.equal(f.reviewCards().length, 0);
  assert.ok(f.skipLogs().length >= 2, 'each skipped done logs its own skip');
});

test('a second done at the same head after escalation, send-back, owed findings, review.by, Lime approval or net higher opens a review card and skippedDoneOf(card) is undefined', async (t) => {
  for (const name of ['escalation', 'send-back', 'owed findings', 'review.by', 'Lime approval', 'net higher']) {
    const f = await floor(t);
    await f.skipAt();
    const reads = f.diffReads();
    f.patch(changeOf(f, name));
    f.done();
    await f.waitFor(() => f.diffReads() > reads && f.skipped() === undefined, name + ': the refused repeat measure');
    f.state.release();
    await f.waitFor(() => !!f.openReview(), name + ': the review card');
    assert.equal(f.skipped(), undefined, name);
  }
});

test('a done after restart runs the git reads again and a 31-line head opens a review card', async (t) => {
  const f = await floor(t);
  await f.restart();
  f.state.reads.length = 0;
  f.work(31);
  f.done();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.ok(f.diffReads() > 0, 'the restarted Hive measured the diff');
  assert.equal(f.skipLogs().length, 0);
});

test('a done at a new 31-line head after a skipped 5-line head opens a review card and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t);
  await f.skipAt();
  const b = f.work(31);
  const reads = f.diffReads();
  f.done();
  await f.waitFor(() => f.diffReads() > reads && f.skipped() === undefined, 'the measure at the new head');
  f.state.release();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.ok(notSkippedLogAt(f, b));
});

async function staleSkipThenLand(t) {
  const f = await floor(t);
  const a = await f.skipAt();
  const reads = f.diffReads();
  f.work(31);
  f.done();
  await f.waitFor(() => f.diffReads() > reads && f.skipped() === undefined, 'the refused measure at head B');
  f.landElsewhere(a);
  await f.waitFor(() => !!f.openReview(), 'the review card after head A landed');
  assert.notEqual(f.card().status, 'done', 'closeAfterMerge did not close the card');
}

test('skip a 5-line done at head A, send a refused 31-line done at head B, then closeAfterMerge does not close the card and a review card is open', staleSkipThenLand);

test('a skip at head A, then a refused 31-line done at head B, then head A landing leaves closeAfterMerge opening a review card, not closing', staleSkipThenLand);

test('a merge tail at head B after a skip at head A treats the done as not skipped and opens a review card', async (t) => {
  const f = await floor(t);
  const a = await f.skipAt();
  const b = f.work(31);
  // A missed delete: the head-A entry is back after the head-B measure, so only the head pin protects the tail.
  f.state.afterMeasure = (id, head) => { if (head === b) f.hive.skippedDones.set(ID, { head: a, by: 'w1' }); };
  f.done();
  f.state.release();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.ok(notSkippedLogAt(f, b));
  assert.equal(f.revokes().filter((r) => r.head === b).length, 0, 'the tail did not treat head B as skipped');
});

// ---- camp-suite evidence re-entry ----

test('a skipped done re-entering with evidence runs the card checks again and opens no review card', async (t) => {
  const f = await floor(t);
  const head = f.work(5);
  f.done();
  await f.waitFor(() => f.landed(head) && f.card().status === 'done', 'the merge and close');
  assert.ok(f.diffReads() >= 2, 'the evidence re-entry measured again');
  assert.equal(f.reviewCards().length, 0);
});

test('an evidence re-entry after escalation, send-back, owed findings, review.by, reassignment, Lime approval or net higher opens a review card and logs review-skip-revoked and skippedDoneOf(card) is undefined', async (t) => {
  for (const name of Object.keys(CHANGES)) {
    const f = await floor(t);
    const release = f.holdSuite();
    const head = f.work(5);
    f.done();
    await f.waitFor(() => { const s = f.skipped(); return s && s.head === head; }, name + ': the skip');
    f.patch(changeOf(f, name));
    release();
    await f.waitFor(() => f.revokes().length > 0, name + ': review-skip-revoked');
    await f.waitFor(() => !!f.openReview(), name + ': the review card');
    assert.equal(f.skipped(), undefined, name);
  }
});

test('a merged skipped card whose skippedDone was lost to a restart opens a review card on its next done', async (t) => {
  const f = await floor(t);
  f.hive.closeAfterMerge = () => 'skipped';
  const head = f.work(5);
  f.done();
  await f.waitFor(() => f.landed(head), 'the merge');
  await f.restart();
  f.done();
  await f.waitFor(() => !!f.openReview(), 'the review card after the restart');
  assert.notEqual(f.card().status, 'done');
});

test('a no-branch done opens a review card and logs no review-skipped-small; a no-branch done after a skip at an older head opens a review card and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t, { noBranch: true });
  f.done();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.equal(f.skipLogs().length, 0);

  const g = await floor(t);
  await g.skipAt();
  g.patch({ branch: undefined });
  g.done('node --test test/ok.test.cjs: 1 passed, 0 failed');
  await g.waitFor(() => g.skipped() === undefined, 'the no-branch done dropped the entry');
  await g.waitFor(() => !!g.openReview(), 'the review card');
});

// ---- the tail and the merge outcomes revoke ----

test('a skipped done whose merge awaits review opens a review card, logs review-skip-revoked and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  const head = f.work(5);
  f.patch({ testsReady: { branch: BRANCH, head } });
  f.done();
  await f.waitFor(() => f.skipLogs().length > 0, 'the skip');
  await f.waitFor(() => f.revokes().length > 0 && !!f.openReview(), 'the revoke and review card');
  assert.equal(f.skipped(), undefined);
});

test('a skipped done held for Lime approval opens a review card, logs review-skip-revoked and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  const release = f.holdSuite();
  const head = f.work(5);
  f.done();
  await f.waitFor(() => { const s = f.skipped(); return s && s.head === head; }, 'the skip');
  f.patch({ approvalRequired: true });
  release();
  await f.waitFor(() => f.revokes().length > 0 && !!f.openReview(), 'the revoke and review card');
  assert.equal(f.skipped(), undefined);
});

test('a skipped done whose merge review is unavailable opens one review card, logs review-skip-revoked and leaves skippedDoneOf(card) undefined; a skipped done with non-blocking findings does the same', async (t) => {
  const unavailable = { ok: false, infra: true, skipped: false, blocking: [], nonBlocking: [], findings: [] };
  const nit = { id: 'nb#1', text: 'src/feature.txt:41 name the added lines' };
  const nonBlocking = { ok: true, skipped: false, blocking: [], nonBlocking: [{ severity: 'non-blocking', text: nit.text }], findings: [nit] };
  for (const [name, rev] of [['unavailable', unavailable], ['non-blocking', nonBlocking]]) {
    const f = await floor(t);
    f.state.rev = rev;
    f.work(5);
    f.done();
    await f.waitFor(() => f.revokes().length > 0 && !!f.openReview(), name + ': the revoke and review card');
    assert.equal(f.reviewCards().length, 1, name + ': one review card');
    assert.equal(f.skipped(), undefined, name);
  }
});

const RED = async () => ({ ok: false, reason: 'Full Camp suite found regressions', failing: ['test/ok.test.cjs: ok'], messages: [{ label: 'test/ok.test.cjs: ok', message: 'boom' }] });

test('a skipped done with a red Camp suite is declined, opens no review card, logs review-skip-revoked gate-red and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  f.state.suite = RED;
  f.work(5);
  f.done();
  await f.waitFor(() => f.revokes().some((r) => r.reason === 'gate-red'), 'review-skip-revoked gate-red');
  assert.equal(f.tip(), f.base, 'nothing merged');
  assert.equal(f.reviewCards().length, 0);
  assert.equal(f.skipped(), undefined);
});

test('a skipped done whose gate is infra-unknown logs review-skip-revoked gate-unknown and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  f.state.suite = async () => { throw new Error('suite leaked temp folders'); };
  f.work(5);
  f.done();
  await f.waitFor(() => f.revokes().some((r) => r.reason === 'gate-unknown'), 'review-skip-revoked gate-unknown');
  assert.equal(f.skipped(), undefined);
});

// The target gains a conflicting commit while the merge review runs.
const conflictRev = (f) => { let once = false; return () => { if (!once) { once = true; fs.appendFileSync(path.join(f.repo, 'src/feature.txt'), 'target edit\n'); git('-C', f.repo, 'commit', '-qam', 'conflicting target edit'); } return CLEAN; }; };
// The target ref is locked while the merge review runs, so the landing fails.
const lockedRev = (f) => () => { fs.writeFileSync(path.join(f.repo, '.git', 'refs', 'heads', 'lime', 'local.lock'), ''); return CLEAN; };

test('a skipped done whose merge conflicts logs review-skip-revoked merge-conflict and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  f.state.rev = conflictRev(f);
  f.work(5);
  f.done();
  await f.waitFor(() => f.revokes().some((r) => r.reason === 'merge-conflict'), 'review-skip-revoked merge-conflict', 60_000);
  assert.equal(f.skipped(), undefined);
});

test('a skipped done whose merge fails logs review-skip-revoked merge-failed and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  f.state.rev = lockedRev(f);
  f.work(5);
  f.done();
  await f.waitFor(() => f.revokes().some((r) => r.reason === 'merge-failed'), 'review-skip-revoked merge-failed', 60_000);
  assert.equal(f.skipped(), undefined);
});

test('a skipped done whose merge review declines logs review-skip-revoked review-declined and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  const bug = { id: 'bl#1', text: 'src/feature.txt:41 crashes on null input' };
  f.state.rev = { ok: true, skipped: false, blocking: [{ severity: 'blocking', text: bug.text }], nonBlocking: [], findings: [bug] };
  f.work(5);
  f.done();
  await f.waitFor(() => f.revokes().some((r) => r.reason === 'review-declined'), 'review-skip-revoked review-declined');
  assert.equal(f.skipped(), undefined);
});

test('a revoke leaves skippedDoneOf(card) undefined, and a repeat done at the same head runs the git reads again', async (t) => {
  const f = await floor(t);
  f.state.suite = RED;
  f.work(5);
  f.done();
  await f.waitFor(() => f.revokes().length > 0, 'the revoke');
  assert.equal(f.skipped(), undefined);
  f.state.suite = GREEN;
  // Card 3523: the decline sent the card back to the pool; w1 takes it again before its repeat done.
  if (!f.card().assignee) assert.ok(f.patch({ assignee: 'w1', status: 'doing' }), 'w1 takes the card back');
  const reads = f.diffReads();
  f.done();
  await f.waitFor(() => f.diffReads() > reads, 'the repeat measure');
});

// ---- recheck at close ----

async function changedBeforeClose(t, name) {
  const f = await floor(t);
  const a = await f.skipAt();
  f.patch(changeOf(f, name));
  f.landElsewhere(a);
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.notEqual(f.card().status, 'done');
  return { f, a };
}

test('a skipped card escalated before close is not closed and opens a review card at the merged head', async (t) => {
  const { f, a } = await changedBeforeClose(t, 'escalation');
  assert.equal(f.openReview().reviewOf.head, a, 'reviews the merged head');
});
test('a skipped card given a sentBackHead before close is not closed and opens a review card', (t) => changedBeforeClose(t, 'send-back'));
test('a skipped card with owed findings before close is not closed and opens a review card', (t) => changedBeforeClose(t, 'owed findings'));
test('a skipped card reassigned before close is not closed and opens a review card', (t) => changedBeforeClose(t, 'reassignment'));
test('a skipped card needing Lime approval before close is not closed and opens a review card', (t) => changedBeforeClose(t, 'Lime approval'));
test('a skipped card with netHigherHeld before close is not closed and opens a review card', (t) => changedBeforeClose(t, 'net higher'));

test('a skipped card escalated before close leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  const a = await f.skipAt();
  f.patch(changeOf(f, 'escalation'));
  f.landElsewhere(a);
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.equal(f.skipped(), undefined);
});

test('a skipped card already closed before closeAfterMerge opens no review card, is not closed twice and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t);
  const a = await f.skipAt();
  f.patch({ status: 'done', result: 'closed by the Boss' });
  f.landElsewhere(a);
  await f.flush();
  assert.equal(f.reviewCards().length, 0);
  assert.equal(f.card().result, 'closed by the Boss');
  assert.equal(f.skipped(), undefined);
});

test('skip a 5-line done at head A, revoke it by a red gate (and again by a failed merge), land head A by another route, then closeAfterMerge does not close the card and a review card is open', async (t) => {
  for (const [name, setup] of [['red gate', (f) => { f.state.suite = RED; }], ['failed merge', (f) => { f.state.rev = lockedRev(f); }]]) {
    const f = await floor(t);
    setup(f);
    const a = f.work(5);
    f.done();
    await f.waitFor(() => f.revokes().length > 0, name + ': the revoke', 60_000);
    assert.equal(f.skipped(), undefined, name);
    try { fs.rmSync(path.join(f.repo, '.git', 'refs', 'heads', 'lime', 'local.lock'), { force: true }); } catch { /* none */ }
    f.landElsewhere(a);
    await f.waitFor(() => !!f.openReview(), name + ': the review card');
    assert.notEqual(f.card().status, 'done', name);
  }
});
