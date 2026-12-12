'use strict';

// Leftover of task-20261207-close-merge-already-landed. Two guards on the close fix:
// (1) a merge link recorded on the card EARLIER is not the close's attestation: only links the close patch adds skip
//     the merge gates; (2) a Camp close whose merge declines reopens the card and answers ok:false (the card stays open).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { patchCard } = loadTs('src/main/campTools.ts');

const CARD = 'close-attest-guard';
const BRANCH = `bulbasaur/${CARD}`;
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}
function commit(dir, rel, text) {
  fs.writeFileSync(path.join(dir, rel), text);
  git(dir, 'add', rel);
  git(dir, 'commit', '-qm', rel);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A HoHo floor: main holds the card's work as a rebase with a conflict fix (other shas, other patch ids) and a
 *  later commit, the landed merge; the worker branch still holds the original two commits in its own worktree. */
async function floor(t, { project = 'HoHo', repoKey = 'HoHo', priorMerge = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'close-attest-guard-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'gt-repo');
  const wt = path.join(root, 'worker-wt');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const TARGET = 'main'; // Card 3987: HoHo keeps worker-test-line gating (a GT close now queues Camp's suite).
  git(repo, 'init', '-q', '-b', TARGET);
  commit(repo, 'base.txt', 'base\n');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'red.txt', 'red tests\n');
  const tip = commit(wt, 'fix.txt', 'fix\n');
  commit(repo, 'red.txt', 'red tests\n');
  commit(repo, 'fix.txt', 'fix, resolved against the stacked card\n');
  const landed = commit(repo, 'stacked.txt', 'stacked card\n');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { [repoKey]: repo } });
  hive.writeTasks([{
    id: CARD,
    title: 'HoHo card whose work landed through a stacked branch',
    assignee: 'bulbasaur',
    status: 'blocked',
    project,
    tokens: TOKENS,
    ...(priorMerge ? { merges: [{ sha: landed.slice(0, 9), repo, target: TARGET }] } : {}),
    branch: BRANCH,
    dependsOn: [],
    createdAt: '2026-12-07T09:00:00.000Z',
    // The real 2098 brief carried no verbatim test result line, so a re-run merge declines on the tests gate.
    brief: `Work on ${BRANCH}; it landed through the stacked card.`,
    notes: 'bulbasaur: done sent; awaiting boss merge'
  }]);

  const close = (passthrough = {}) => {
    const sent = patchCard({
      hiveRoot: path.join(home, 'hive'),
      id: CARD,
      status: 'done',
      ...(project === 'PokeCamp' ? { tokens: TOKENS } : {}),
      passthrough,
      outboxDir: path.join(home, 'hive', 'agents', 'god', 'outbox')
    });
    assert.equal(sent.ok, true, sent.error);
    hive.routeOnce();
    const receiptPath = path.join(home, 'hive', 'agents', 'god', 'outbox', '.receipts', `${sent.patchPayload.receiptId}.json`);
    return JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  };
  const cardNow = () => hive.readLedger().find((c) => c.id === CARD);
  const rows = (kind) => hive.logTail(500).filter((r) => r.kind === kind && r.id === CARD);
  return { repo, tip, landed, close, cardNow, rows };
}

test('an earlier merge link on the card is not close attestation: the close still runs the merge gates', async (t) => {
  const f = await floor(t, { priorMerge: true });
  assert.ok(git(f.repo, 'cat-file', '-t', f.landed) === 'commit', 'fixture: the recorded merge is on the target');

  const res = f.close();

  assert.equal(f.rows('auto-merge-decline').length, 1, `the merge gates ran and declined: ${JSON.stringify(f.rows('auto-merge-decline'))}`);
  assert.equal(f.rows('auto-merge-skip').length, 0, JSON.stringify(f.rows('auto-merge-skip')));
  assert.equal(res.outcome, 'applied', JSON.stringify(res));
  assert.match(res.note ?? '', /merge declined/, JSON.stringify(res));
});

test('a Camp close whose merge does not happen stays ok:false and the card stays open', async (t) => {
  const f = await floor(t, { project: 'PokeCamp', repoKey: 'Camp' });

  const res = f.close();

  // Camp merges into lime/local, which this floor lacks: the merge cannot happen, so the close is refused.
  assert.equal(res.outcome, 'refused', JSON.stringify(res));
  assert.match(res.reason ?? res.error ?? '', /stays open/, JSON.stringify(res));
  assert.notEqual(f.cardNow().status, 'done', 'the card is reopened, not done');
});
