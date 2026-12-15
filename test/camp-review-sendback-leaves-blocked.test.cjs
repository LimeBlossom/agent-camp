'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no extra turns' };

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

const commit = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

function makeRepos(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-review-sendback-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'src/feature.txt', 'feature work\n');
  return { tmp, repo, scratch, wt };
}

async function setupFloor(t, repos, { cardOverrides = {}, reviewResult } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-review-sendback-floor-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho'), Camp: repos.repo } });
  hive.setApprovedMergeDeps({ scratchRoot: repos.scratch, cleanup: () => false });
  hive.writtenAtOf = () => Date.now();
  hive.setMergeReviewer({
    reviewBranch: async () => reviewResult ?? {
      ok: true,
      skipped: false,
      blocking: [{ text: 'missing null check in foo.ts' }],
      nonBlocking: []
    }
  });
  hive.writeTasks([{
    id: 'c',
    title: 'Card',
    assignee: 'w1',
    status: 'blocked',
    notes: 'awaiting boss merge',
    project: 'PokeCamp',
    steps: [{ title: 'work', kind: 'code' }],
    dependsOn: [],
    tokens: TOKENS,
    branch: BRANCH,
    ...cardOverrides,
  }]);
  return { home, hive };
}

function readInbox(home, agentId) {
  const dir = path.join(home, 'hive', 'agents', agentId, 'inbox');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

test('blocking merge-review finding reopens the card (todo, rework recorded) before mailing Boss sent back', async (t) => {
  const repos = makeRepos(t);
  const { home, hive } = await setupFloor(t, repos);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');

  let cardStatusAtBossMail;
  const origSend = hive.send.bind(hive);
  hive.send = (partial, sender) => {
    if (partial.to === 'god-1' && typeof partial.subject === 'string' && partial.subject.includes('sent back to w1')) {
      const card = hive.readLedger().find((x) => x.id === 'c');
      cardStatusAtBossMail = card?.status;
    }
    return origSend(partial, sender);
  };

  await hive.runPreMergeReviewAndFinish(
    'w1',
    'god-1',
    {
      id: 'm1',
      from: 'w1',
      to: 'god-1',
      act: 'done',
      subject: 'Done c',
      body: `Implemented on ${BRANCH} @ ${head.slice(0, 8)} in ${repos.wt}.\n\n# tests 12\n# pass 12\n# fail 0`,
      timestamp: new Date().toISOString(),
      writtenAt: Date.now(),
    },
    { repo: repos.repo, branch: BRANCH, head, target: TARGET, testLine: '# tests 12\n# pass 12\n# fail 0', cardId: 'c', worktree: repos.wt },
    hive.readLedger(),
    [{ id: 'god-1', name: 'Boss' }, { id: 'w1', name: 'Worker' }],
    false
  );

  const card = hive.readLedger().find((x) => x.id === 'c');
  assert.equal(card.status, 'todo', `card must be reopened to todo; bossInbox=${JSON.stringify(readInbox(home, 'god-1').map((m) => m.subject))}; w1Inbox=${JSON.stringify(readInbox(home, 'w1').map((m) => ({ s: m.subject, b: m.body })))}`);
  assert.equal(card.sendBacks, 1, 'sendBacks counter must be incremented');
  assert.ok(Array.isArray(card.sendBackHistory) && card.sendBackHistory.length === 1, 'sendBackHistory must record the send-back');
  assert.match(card.sendBackHistory[0].answer, /missing null check in foo\.ts/);
  assert.match(card.notes, /rework from harness:/);
  // Card 2409: the findings reach the worker's fresh session through the brief, and the review send-back is counted apart.
  assert.match(card.brief ?? '', /missing null check in foo\.ts/);
  assert.equal(card.reviewSendBacks, 1);

  assert.equal(cardStatusAtBossMail, 'todo', 'card must already be todo when Boss is mailed sent back');

  // Card 2478: the send-back is the card move; the worker gets no mail.
  assert.equal(readInbox(home, 'w1').filter((m) => m.rework === 'c').length, 0, 'the worker is not mailed the rework');
  assert.equal(card.escalation, undefined, 'escalate:false leaves the tier alone');

  // Card 2396: the harness already sent the card back, so the Boss reads it as a digest line, not an inbox wake.
  const bossInbox = [...readInbox(home, 'god-1'), ...filedDigest(hive, 'god-1')];
  const sentBackMail = bossInbox.find((m) => m.act === 'inform' && m.subject.includes('sent back to w1'));
  assert.ok(sentBackMail, 'Boss must receive sent back inform');
});

test('blocking merge-review finding does not claim sent back when rework cannot be applied', async (t) => {
  const repos = makeRepos(t);
  const { home, hive } = await setupFloor(t, repos, { cardOverrides: { assignee: 'w2' } });
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');

  await hive.runPreMergeReviewAndFinish(
    'w1',
    'god-1',
    {
      id: 'm1',
      from: 'w1',
      to: 'god-1',
      act: 'done',
      subject: 'Done c',
      body: `Implemented on ${BRANCH} @ ${head.slice(0, 8)} in ${repos.wt}.\n\n# tests 12\n# pass 12\n# fail 0`,
      timestamp: new Date().toISOString(),
      writtenAt: Date.now(),
    },
    { repo: repos.repo, branch: BRANCH, head, target: TARGET, testLine: '# tests 12\n# pass 12\n# fail 0', cardId: 'c', worktree: repos.wt },
    hive.readLedger(),
    [{ id: 'god-1', name: 'Boss' }, { id: 'w1', name: 'Worker' }],
    false
  );

  const bossInbox = readInbox(home, 'god-1');
  const sentBackMail = bossInbox.find((m) => m.act === 'inform' && m.subject && m.subject.includes('sent back to w1'));
  assert.equal(sentBackMail, undefined, 'Boss must not be told sent back when rework was refused');
});

test('a card at the send-back cap with a blocking finding stays in boss-triage: hold mail, no review reopened, no merge', async (t) => {
  const repos = makeRepos(t);
  const { home, hive } = await setupFloor(t, repos, { cardOverrides: { status: 'doing', sendBacks: 2, review: { requestedAt: new Date().toISOString() } } });
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const targetBefore = git('-C', repos.repo, 'rev-parse', TARGET);
  await hive.runPreMergeReviewAndFinish('w1', 'god-1', {
    id: 'm1', from: 'w1', to: 'god-1', act: 'done', subject: 'Done c',
    body: `Implemented on ${BRANCH} @ ${head.slice(0, 8)} in ${repos.wt}.\n\n# tests 12\n# pass 12\n# fail 0`,
    timestamp: new Date().toISOString(), writtenAt: Date.now(),
  }, { repo: repos.repo, branch: BRANCH, head, target: TARGET, testLine: '# tests 12\n# pass 12\n# fail 0', cardId: 'c', worktree: repos.wt },
  hive.readLedger(), [{ id: 'god-1', name: 'Boss' }, { id: 'w1', name: 'Worker' }], false);
  const card = hive.readLedger().find((x) => x.id === 'c');
  assert.ok(card.bossTriage, 'the card waits in boss-triage');
  assert.equal(card.review, undefined, 'the hold must not reopen review');
  assert.equal(git('-C', repos.repo, 'rev-parse', TARGET), targetBefore, 'nothing merged');
  assert.ok(readInbox(home, 'god-1').some((m) => /held after 2 send-backs|hand merge/.test(`${m.subject} ${m.body}`)), 'the Boss is mailed the hold');
});
