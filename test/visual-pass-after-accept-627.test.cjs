'use strict';

// Card task-20261222075626-627, Boss 12-24 (card 642): the reviewer accepted a head while its visual PASS could not be
// recorded. The accept moved the card back to the pool, the stale-review sweep cleared the accept six seconds later, and
// the done sent after the PASS opened a third review of the same head.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const CARD = 'c642';
const BRANCH = 'w1/c642';

const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
function commit(dir, file) {
  fs.writeFileSync(path.join(dir, file), file);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', file);
}

async function floor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pass-627-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'wt');
  const home = path.join(root, 'home');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  commit(repo, 'base.txt');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'master');
  commit(wt, 'win.test.txt');
  const testsHead = git(wt, 'rev-parse', 'HEAD');
  fs.mkdirSync(path.join(wt, 'Assets'));
  commit(wt, 'Assets/win.png');
  const hive = new HiveManager(() => home);
  t.after(() => hive.flushWrites());
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'rev', name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: 'snivy', name: 'Snivy', provider: 'claude', cwd: home, role: 'Visual Taste Expert, Image Verification' });
  hive.gtSuiteRunner = async () => ({ ok: true, line: 'suite green' });
  hive.setFfMergeDeps({ repos: { GT: repo } });
  const tip = git(repo, 'rev-parse', BRANCH);
  // A code card whose diff touches a picture, as card 642 did: it owes a visual PASS before it merges.
  hive.writeTasks([{ id: CARD, title: 'Win screen', assignee: 'w1', assignment: 'pool', status: 'doing', project: 'GT', kind: 'code', branch: BRANCH, testsReady: { branch: BRANCH, head: testsHead, worktree: wt, by: 'w1', uncovered: [] } }]);
  const send = (agent, name, message) => fs.writeFileSync(path.join(home, 'hive', 'agents', agent, 'outbox', name), JSON.stringify(message));
  // The accept replays the done, and the replay runs the suite before it merges: a few rounds of routing.
  const settle = async () => {
    for (let round = 0; round < 3; round += 1) { await hive.routeSettled(); await hive.campSuiteQueue; }
    await hive.flushWrites();
  };
  const card = () => hive.tasks().tasks.find((c) => c.id === CARD);
  const reviews = () => hive.tasks().tasks.filter((c) => c.reviewOf?.card === CARD);
  const merged = () => { try { git(repo, 'merge-base', '--is-ancestor', tip, 'master'); return true; } catch { return false; } };
  const done = (name) => send('w1', name, { to: 'boss', act: 'done', cardId: CARD, subject: `${CARD} done`, body: `Branch ${BRANCH} (worktree ${wt})\nHitTests verbatim: Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31` });
  return { root, hive, tip, send, settle, card, reviews, merged, done };
}

test('an accept that lacks only the visual PASS stays on the card, and the PASS lets it merge with no new review', async (t) => {
  const f = await floor(t);
  f.done('done.json');
  await f.settle();
  const [review] = f.reviews();
  assert.ok(review, 'the done went on to a reviewer');
  f.send('rev', 'report.json', {
    to: 'boss', act: 'done', cardId: review.id, subject: 'accept', body: 'accept',
    review: { card: CARD, head: f.tip, verdict: 'accept', fixes: [], escalate: false, tokens: { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no model turns added' }, coverage: [{ step: 1, evidence: 'win.png' }, { step: 2, evidence: 'win.png' }] }
  });
  await f.settle();
  assert.equal(f.merged(), false, 'no PASS yet, so nothing merged');
  assert.equal(f.card().reviewPassed?.head, f.tip, 'the accept is on the card');

  await f.hive.settleStalePassedReviews();
  assert.equal(f.card().reviewPassed?.head, f.tip, 'the sweep keeps an accept that only waits for the PASS');
  assert.equal(f.card().assignee, 'w1', 'back with the author, who captures the still');

  const png = path.join(f.root, 'judged.png');
  fs.writeFileSync(png, 'png');
  f.send('snivy', 'pass.json', {
    act: 'visual-verdict',
    body: { id: CARD, verdict: 'PASS', head: f.tip, imagePath: png, imageSha256: crypto.createHash('sha256').update('png').digest('hex'), question: 'Does it read?', depicts: 'none: a win screen' }
  });
  await f.settle();
  assert.equal(f.card().visualVerdict?.head, f.tip, 'the PASS landed');
  await f.hive.settleStalePassedReviews();

  f.hive.patchTask(CARD, { status: 'doing' });
  f.done('done-again.json');
  await f.settle();
  assert.equal(f.reviews().length, 1, 'no second review');
  assert.equal(f.merged(), true, 'the accepted head merged');
});
