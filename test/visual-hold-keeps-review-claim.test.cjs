'use strict';

// A done held for a missing visual PASS still opens its review, and that review releases the card. The hold therefore
// only mails: asking for a fresh done there started a session on a card its worker no longer held. The accept is what
// hands the card back (test/visual-pass-after-accept-627.test.cjs).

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


// Review round 2: the hold starts w1 fresh on the card, then the review opened by the same done releases it.
test('a visual-PASS hold starts no fresh session on a card the worker does not hold afterwards', async (t) => {
  const f = await floor(t);
  f.hive.setLiveAgentSource(() => ['w1']);
  const starts = [];
  const orig = f.hive.startFresh.bind(f.hive);
  f.hive.startFresh = (...a) => { starts.push(a[0] + '/' + a[1]); return orig(...a); };
  f.done('done.json');
  await f.settle();
  assert.ok(starts.length === 0 || f.card().assignee === 'w1', 'started ' + starts.join(',') + ' but the card names "' + f.card().assignee + '"');
});
