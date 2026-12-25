'use strict';

// Card task-20261220191056-448: the harness merge ask on an art card embeds the card's review image, and is refused with none.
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
const { approvalAskBody, approvalReviewMedia } = loadTs('src/main/bossHoldRouting.ts');

function makeRepo(t, branch = 'wally/a1') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-448-repo-'));
  t.after(() => rmTree(dir));
  const g = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' } }).trim();
  g(['init', '-b', 'lime/local']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
  g(['add', 'a.txt']);
  g(['commit', '-m', 'base']);
  g(['checkout', '-b', branch]);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'branch\n');
  g(['add', 'a.txt']);
  g(['commit', '-m', 'work']);
  return { repo: dir, worktree: dir, branch, target: 'lime/local', head: g(['rev-parse', 'HEAD']) };
}

function passFor(head, imagePath) {
  const sha = crypto.createHash('sha256').update(fs.readFileSync(imagePath)).digest('hex');
  return { verdict: 'PASS', by: 'snivy', head, imagePath, imageSha256: sha, at: new Date().toISOString(), question: 'review', depicts: 'none: flame effect' };
}

function floor(t, card, source) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-448-'));
  t.after(() => rmTree(home));
  const hiveDir = path.join(home, 'hive');
  fs.mkdirSync(path.join(hiveDir, 'research', 'a1'), { recursive: true });
  const img = path.join(hiveDir, 'research', 'a1', 'review.png');
  fs.writeFileSync(img, 'png');
  const finalCard = typeof card === 'function' ? card(img) : card;
  const ledger = path.join(hiveDir, 'tasks.json');
  fs.writeFileSync(ledger, JSON.stringify({ tasks: [finalCard] }));
  const hive = new HiveManager(() => home);
  return { hive, hiveDir, img, source, card: () => JSON.parse(fs.readFileSync(ledger, 'utf8')).tasks[0] };
}
const base = (extra) => ({ id: 'a1', title: 'Splat felt', status: 'doing', assignee: 'wally', assignment: 'direct', priority: 'medium', project: 'PokeCamp', ...extra });

test('approvalReviewMedia keeps every existing image and video, markdown or bare path', () => {
  const root = '/h';
  const brief = '![a](research/a1/review.png) ![b](research/other/x.png) ![c](research/a1/gone.png) still /w/sweep_1920x1080.png and clip `/w/run.mp4`';
  const got = approvalReviewMedia({ id: 'a1', brief }, root, (p) => !p.endsWith('gone.png'));
  assert.deepEqual(got.images, [path.resolve(root, 'research/a1/review.png'), path.resolve(root, 'research/other/x.png'), '/w/sweep_1920x1080.png']);
  assert.deepEqual(got.videos, ['/w/run.mp4']);
  assert.match(approvalAskBody({ id: 'a1' }, { reason: 'r', netHigher: false, images: got.images, videos: got.videos }).humanQAAppend.q, /!\[review\]\(\/h\/research\/a1\/review\.png\)[\s\S]*`\/w\/run\.mp4`/);
  assert.doesNotMatch(approvalAskBody({ id: 'a1' }, { reason: 'r', netHigher: false }).humanQAAppend.q, /!\[/);
});

test('a held merge ask on a splat card embeds the review image from its brief', (t) => {
  const source = makeRepo(t);
  const f = floor(t, (img) => base({ kind: 'splat', brief: 'Done. ![review](research/a1/review.png)', visualVerdict: passFor(source.head, img) }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'art needs approval', source }), true);
  const qa = f.card().humanQA;
  assert.equal(qa.length, 1);
  assert.ok(qa[0].q.includes('![review](' + path.join(f.hiveDir, 'agents/harness/shots/review.png') + ')'), qa[0].q);
});

test('a splat card with no image or verdict is refused: no ask, the worker is told to capture one', async (t) => {
  const source = makeRepo(t);
  const f = floor(t, base({ kind: 'splat', brief: 'no image here' }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'art needs approval', source }), true);
  const c = f.card();
  assert.ok(!c.humanQA?.length, 'no ask issued');
  assert.match(JSON.stringify(c), /visual PASS|no review image/);
});

test('a code card ask is unchanged: no image, ask issued', (t) => {
  const source = makeRepo(t);
  const f = floor(t, base({ title: 'Plain logic', brief: 'plain' }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  const qa = f.card().humanQA;
  assert.equal(qa.length, 1);
  assert.doesNotMatch(qa[0].q, /!\[/);
});

test('the link the worker instruction spells out is accepted', (t) => {
  const f = floor(t, base({ kind: 'splat', brief: 'x' }));
  const { noReviewImageInstruction } = loadTs('src/main/bossHoldRouting.ts');
  const link = noReviewImageInstruction('a1').match(/!\[review\]\(([^)]*)\)/)[1].replace('<file>', 'review');
  const got = approvalReviewMedia({ id: 'a1', brief: `![review](${link})` }, f.hiveDir, (p) => p.endsWith('review.png')).images;
  assert.deepEqual(got, [path.join(f.hiveDir, 'research/a1/review.png')]);
});

test('an ownerless art card refused twice carries the instruction once', (t) => {
  const source = makeRepo(t);
  const f = floor(t, base({ kind: 'splat', brief: 'no image here', assignee: undefined, bossTriage: 'held' }), source);
  for (let i = 0; i < 2; i++) assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'art needs approval', source }), true);
  const hits = JSON.stringify(f.card()).match(/no valid Snivy visual PASS/g) || [];
  assert.equal(hits.length, 1);
});

test('an owned art card refused twice moves to its owner both times', (t) => {
  const source = makeRepo(t);
  const f = floor(t, base({ kind: 'splat', brief: 'no image here' }), source);
  let moves = 0;
  const orig = f.hive.cardMove;
  f.hive.cardMove = function (...a) { moves++; return orig.apply(this, a); };
  for (let i = 0; i < 2; i++) assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'art needs approval', source }), true);
  assert.equal(moves, 2);
});

test('a bare absolute image path in the brief on a visual card is embedded (1952 shape)', (t) => {
  const source = makeRepo(t);
  const f = floor(t, base({ kind: 'image-making', brief: 'Still: ' + path.join(os.tmpdir(), 'x-nonexistent.png') }), source);
  const g = floor(t, (real) => base({ kind: 'image-making', brief: 'Still: ' + real, visualVerdict: passFor(source.head, real) }), source);
  assert.equal(g.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.match(g.card().humanQA[0].q, /!\[review\]\(.*shots\/review\.png\)/);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.ok(!f.card().humanQA?.length, 'missing file: no ask');
});

test('a bugFix code card with no image is sent back, not asked', (t) => {
  const source = makeRepo(t);
  const f = floor(t, base({ title: 'Fix crash', bugFix: true, brief: 'fixed' }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.ok(!f.card().humanQA?.length);
  assert.match(JSON.stringify(f.card()), /no review image/);
});
