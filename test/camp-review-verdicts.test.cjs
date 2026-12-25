'use strict';
// Lime 2026-12-05: merge-review findings must be judged before the card closes (typed reviewVerdicts).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { findingIdsForCard, writeReviewVerdicts } = loadTs('src/main/reviewVerdicts.ts');
const { patchCard, CAMP_MCP_TOOLS, mergeBranch } = loadTs('src/main/campTools.ts');

const tokens = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'r' };
const card = { id: 'c1', status: 'blocked', project: 'PokeCamp', merge: undefined, merges: [{ sha: 'abcdef1234567890', repo: '/r', target: 'lime/local' }], notes: 'ff-merged squirtle/x 52e7cc989', assignee: 'w', tokens };
const close = (body, ids = ['abcdef123#1', 'abcdef123#2'], extraCards = []) => planTaskMessage({
  act: 'task-patch', sender: 'boss', isBoss: true, tasks: [card, ...extraCards], now: 'n',
  body: { id: 'c1', status: 'done', ...body }, reviewFindingIds: () => ids
});

test('a close with findings and no reviewVerdicts is refused naming each finding', () => {
  const p = close({});
  assert.equal(p.ok, false);
  assert.match(p.reason, /abcdef123#1, abcdef123#2/);
});

test('a close missing one verdict names only that finding', () => {
  const p = close({ reviewVerdicts: { 'abcdef123#1': 'false' } });
  assert.equal(p.ok, false);
  assert.match(p.reason, /abcdef123#2/);
  assert.doesNotMatch(p.reason, /abcdef123#1[^0-9]/);
});

test('a real finding closes as fixed, or on an existing follow-up card with its outOfScope reason (card 2409)', () => {
  const v = (x) => ({ 'abcdef123#1': 'fixed', 'abcdef123#2': x });
  const OUT = { outOfScope: 'the flake is in the GT build script, a repo this card never touches' };
  assert.equal(close({ reviewVerdicts: v('real') }).ok, false);
  assert.match(close({ reviewVerdicts: v({ verdict: 'real' }) }).reason, /outOfScope/);
  assert.match(close({ reviewVerdicts: v({ verdict: 'real', card: 'nope', ...OUT }) }).reason, /does not exist/);
  assert.equal(close({ reviewVerdicts: v({ verdict: 'real', card: 'c2' }) }, undefined, [{ id: 'c2', status: 'todo' }]).ok, false, 'a follow-up card needs its outOfScope reason');
  const ok = close({ reviewVerdicts: v({ verdict: 'real', card: 'c2', ...OUT }) }, undefined, [{ id: 'c2', status: 'todo' }]);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.patch.reviewVerdicts['abcdef123#2'], { verdict: 'real', card: 'c2', ...OUT });
});

test('every finding judged passes; merge:false and no findings are exempt', () => {
  assert.equal(close({ reviewVerdicts: { 'abcdef123#1': 'false', 'abcdef123#2': 'fixed' } }).ok, true);
  assert.equal(close({ merge: false }).ok, true);
  assert.equal(close({}, []).ok, true);
});

test('a malformed verdict is refused', () => {
  assert.equal(close({ reviewVerdicts: { 'abcdef123#1': 'maybe', 'abcdef123#2': 'false' } }).ok, false);
  assert.equal(close({ reviewVerdicts: 'x' }).ok, false);
});

test('the harness writes the verdicts file itself and finds findings by the typed merges', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-'));
  fs.writeFileSync(path.join(root, 'merge-review-scorecard.json'), JSON.stringify([
    { id: 'abcdef123#1', head: 'abcdef1234567890', repo: '/r', text: 'a' }, { id: 'ffff00000#1', head: 'ffff000001111', text: 'b' }]));
  assert.deepEqual(findingIdsForCard(root, card), ['abcdef123#1']);
  fs.writeFileSync(path.join(root, 'merge-review-verdicts.json'), JSON.stringify({ old: { verdict: 'real', missed: true } }));
  writeReviewVerdicts(root, { 'abcdef123#1': { verdict: 'real', card: 'c2' }, 'abcdef123#2': 'false' });
  const got = JSON.parse(fs.readFileSync(path.join(root, 'merge-review-verdicts.json'), 'utf8'));
  assert.deepEqual(got.old, { verdict: 'real', missed: true });
  assert.deepEqual(got['abcdef123#1'], { verdict: 'real', card: 'c2' });
  assert.deepEqual(got['abcdef123#2'], { verdict: 'false' });
});

test('the patch_card tool refuses an unjudged close and documents the field', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-'));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [card] }));
  fs.writeFileSync(path.join(root, 'merge-review-scorecard.json'), JSON.stringify([{ id: 'abcdef123#1', head: 'abcdef1234567890', text: 'a' }]));
  const r = patchCard({ id: 'c1', status: 'done', hiveRoot: root, agentDir: root, outboxDir: root, passthrough: {} });
  assert.equal(r.ok, false);
  assert.match(r.error, /abcdef123#1/);
  const tool = CAMP_MCP_TOOLS.find((t) => t.name === 'patch_card');
  assert.ok(tool.inputSchema.properties.reviewVerdicts);
});

test('findings come only from the typed merges: a merge note in free text links nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-'));
  fs.writeFileSync(path.join(root, 'merge-review-scorecard.json'), JSON.stringify([{ id: '52e7cc989#1', head: '52e7cc989aaaa', repo: '/r', text: 'a' }, { id: 'abcdef123#9', head: 'abcdef1234567890', repo: '/other', text: 'b' }]));
  assert.deepEqual(findingIdsForCard(root, { id: 'x', notes: 'ff-merged squirtle/floor-sdk-resync 52e7cc989 merged 52e7cc989' }), []);
  assert.deepEqual(findingIdsForCard(root, card), []); // same sha but the finding is on another repo
  assert.deepEqual(findingIdsForCard(root, { id: 'x', merges: [{ sha: '52e7cc989', repo: '/r', target: 't' }] }), ['52e7cc989#1']);
});

test('a harness mergesAppend records {sha, repo, target} on the card, once', () => {
  const send = (tasks) => planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks, now: 'n', body: { id: 'c1', mergesAppend: { sha: 'ABCDEF1234', repo: '/r', target: 'main' } } });
  const p = send([{ id: 'c1', status: 'blocked' }]);
  assert.equal(p.ok, true);
  assert.deepEqual(p.patch.merges, [{ sha: 'abcdef1234', repo: '/r', target: 'main' }]);
  assert.equal(send([{ id: 'c1', status: 'blocked', merges: p.patch.merges }]).patch.merges.length, 1);
  const bad = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: [{ id: 'c1' }], now: 'n', body: { id: 'c1', mergesAppend: { sha: 'zz' } } });
  assert.equal(bad.ok, false);
});

test('the Boss merge tool given a card id records the merge on the card; without one it records nothing', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-merge-'));
  const git = (...a) => spawnSync('git', a, { encoding: 'utf8' });
  const commit = (dir, f) => { fs.writeFileSync(path.join(dir, f), f); git('-C', dir, 'add', f); git('-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-m', f); };
  const repo = path.join(tmp, 'repo'); const wt = path.join(tmp, 'wt');
  git('init', '-b', 'main', repo); commit(repo, 'a');
  git('clone', repo, wt); git('-C', wt, 'checkout', '-b', 'feat'); commit(wt, 'b');
  const tip = git('-C', wt, 'rev-parse', 'HEAD').stdout.trim();
  const outbox = path.join(tmp, 'outbox');
  const run = (cardId) => mergeBranch({ repo, worktree: wt, branch: 'feat', target: 'main', cardId, hiveRoot: tmp, outboxDir: outbox });
  assert.equal(run('c1').ok, true);
  const files = fs.readdirSync(outbox);
  assert.equal(files.length, 1);
  const msg = JSON.parse(fs.readFileSync(path.join(outbox, files[0]), 'utf8'));
  assert.equal(msg.to, 'harness'); assert.equal(msg.act, 'task-patch');
  assert.deepEqual(msg.body, { id: 'c1', mergesAppend: { sha: tip, repo, target: 'main', source: tip } });
  fs.rmSync(outbox, { recursive: true });
  assert.equal(run(undefined).ok, true);
  assert.equal(fs.existsSync(outbox), false);
});

test('a Boss merge_tool merge with findings is refused on close without verdicts', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-'));
  const c = { ...card, notes: 'ff-merged squirtle/x 52e7cc989', merges: [{ sha: '52e7cc989', repo: '/r', target: 'lime/local' }] };
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [c] }));
  fs.writeFileSync(path.join(root, 'merge-review-scorecard.json'), JSON.stringify([{ id: '52e7cc989#1', head: '52e7cc989aaaa', repo: '/r', text: 'a' }]));
  const r = patchCard({ id: 'c1', status: 'done', hiveRoot: root, agentDir: root, outboxDir: root, passthrough: {} });
  assert.equal(r.ok, false);
  assert.match(r.error, /52e7cc989#1/);
});
