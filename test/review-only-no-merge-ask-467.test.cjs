'use strict';

// Card task-20261220203311-467: a card with no branch or merge to approve never gets a merge-approval ask.
require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function floor(t, card) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-467-'));
  t.after(() => rmTree(home));
  const hiveDir = path.join(home, 'hive');
  fs.mkdirSync(path.join(hiveDir, 'research', 'g1'), { recursive: true });
  fs.writeFileSync(path.join(hiveDir, 'research', 'g1', 'review.png'), 'png');
  const ledger = path.join(hiveDir, 'tasks.json');
  fs.writeFileSync(ledger, JSON.stringify({ tasks: [card] }));
  return { hive: new HiveManager(() => home), card: () => JSON.parse(fs.readFileSync(ledger, 'utf8')).tasks[0] };
}
const gate = (extra) => ({ id: 'g1', title: 'Gate', status: 'doing', assignee: 'snivy', assignment: 'direct', priority: 'high', project: 'PokeCamp', kind: 'visual-judgment', ...extra });

test('a visual-judgment gate with no branch gets no merge-approval ask', (t) => {
  const f = floor(t, gate({ brief: 'FAIL: felt looks wrong' }));
  assert.equal(f.hive.routeBossHold('g1', 'approval', { reason: 'the card needs Lime\'s approval' }), false);
  assert.ok(!(f.card().humanQA || []).length);
});

test('a visual-judgment card with a branch is still handed over, to the Boss', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-467-repo-'));
  t.after(() => rmTree(dir));
  const g = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' } }).trim();
  g(['init', '-b', 'lime/local']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
  g(['add', 'a.txt']);
  g(['commit', '-m', 'base']);
  g(['checkout', '-b', 'wally/g1']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'branch\n');
  g(['add', 'a.txt']);
  g(['commit', '-m', 'work']);
  const head = g(['rev-parse', 'HEAD']);
  const f = floor(t, gate({ brief: '![review](research/g1/review.png)' }));
  const img = path.join(f.hive.root(), 'research', 'g1', 'review.png');
  const sha = crypto.createHash('sha256').update(fs.readFileSync(img)).digest('hex');
  f.hive.patchTask('g1', { visualVerdict: { verdict: 'PASS', by: 'snivy', head, imagePath: img, imageSha256: sha, at: new Date().toISOString(), question: 'ok?', depicts: 'none: flame effect' } });
  const source = { repo: dir, worktree: dir, branch: 'wally/g1', target: 'lime/local', head };
  assert.equal(f.hive.routeBossHold('g1', 'approval', { reason: 'r', source }), true);
  assert.ok(!(f.card().humanQA || []).length, 'no Lime ask');
  assert.equal(f.card().bossTriage.waitingOn, 'boss');
  assert.equal(f.card().approvalHandoff.source.head, head);
});

// The real accept path: the reviewer accepts a done on a card (reviewAccept), not the hold router alone.
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'fixture' };
const accept = (card, of) => ({ rc: { id: 'rv1', kind: 'review', status: 'doing', reviewOf: { card, ...of } },
  report: { card, head: of.head, verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'seen' }], tokens: TOKENS, leftovers: [] } });

test('accepting a no-branch visual-judgment gate closes it with no Lime ask', async (t) => {
  const f = floor(t, gate({ brief: 'FAIL: felt looks wrong', tokens: TOKENS }));
  const { rc, report } = accept('g1', {});
  f.hive.reviewAccept(f.hive.readLedger().find((c) => c.id === 'g1'), rc, report, 'sprig');
  await f.hive.flushWrites();
  const c = f.card();
  assert.ok(!(c.humanQA || []).length, 'no humanQA ask');
  assert.notEqual(c.bossTriage && c.bossTriage.waitingOn, 'lime');
  assert.equal(c.status, 'done');
});

test('accepting a no-branch card with an explicit approvalRequired still holds for Lime', async (t) => {
  const f = floor(t, gate({ kind: 'code', approvalRequired: true, brief: 'x', tokens: TOKENS }));
  const { rc, report } = accept('g1', {});
  f.hive.reviewAccept(f.hive.readLedger().find((c) => c.id === 'g1'), rc, report, 'sprig');
  await f.hive.flushWrites();
  assert.notEqual(f.card().status, 'done');
});

test('Snivy gate shape (418/509): visual-judgment, no branch, approvalRequired set, still no merge ask to Lime', async (t) => {
  const f = floor(t, gate({ approvalRequired: true, brief: 'FAIL: felt looks wrong', tokens: TOKENS }));
  const { rc, report } = accept('g1', {});
  f.hive.reviewAccept(f.hive.readLedger().find((c) => c.id === 'g1'), rc, report, 'sprig');
  await f.hive.flushWrites();
  const c = f.card();
  assert.ok(!(c.humanQA || []).length, 'no humanQA ask');
  assert.notEqual(c.bossTriage && c.bossTriage.waitingOn, 'lime');
  assert.equal(c.review, undefined, 'not sent back for review images');
});

test('accepting a review-only gate with tokens.net higher mails the Boss a needs_boss exception, not a Lime merge ask', async (t) => {
  const higher = { ...TOKENS, net: 'higher' };
  const f = floor(t, gate({ brief: 'FAIL: felt looks wrong', tokens: higher }));
  const seen = [];
  const orig = f.hive.bossException.bind(f.hive);
  f.hive.bossException = (...a) => { seen.push(a); return orig(...a); };
  const { rc, report } = accept('g1', {});
  report.tokens = higher;
  f.hive.reviewAccept(f.hive.readLedger().find((c) => c.id === 'g1'), rc, report, 'sprig');
  await f.hive.flushWrites();
  assert.equal(seen.length, 1);
  assert.notEqual(seen[0][1], 'lime');
  assert.ok(!/ask_lime|on_approve/i.test(seen[0][4]), 'no merge-approval instruction');
  assert.equal(f.card().bossTriage.waitingOn, 'boss');
});
