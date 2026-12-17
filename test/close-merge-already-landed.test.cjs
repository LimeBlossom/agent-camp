'use strict';

// Card task-20261207-close-merge-already-landed: 2098's commits landed on GT master through a stacked branch, rebased
// with a conflict fix (new shas, new patch ids). The Boss closed 2098 with status done + mergesAppend naming the landed
// sha. Camp re-ran the merge at close, declined it (no verbatim test line) and answered ok:false although the close
// had applied. (1) A close whose own patch records a merge already on the target has nothing left to merge.
// (2) A close the ledger applied never answers ok:false; the decline rides along as a note.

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

const CARD = 'gt-close-already-landed';
const BRANCH = `bulbasaur/${CARD}`;
const TARGET = 'main'; // Card 3987: HoHo keeps worker-test-line gating (a GT close now queues Camp's suite).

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
async function floor(t, cardExtra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-close-landed-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'gt-repo');
  const wt = path.join(root, 'worker-wt');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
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
  hive.setFfMergeDeps({ repos: { HoHo: repo } });
  hive.writeTasks([{
    id: CARD,
    title: 'HoHo card whose work landed through a stacked branch',
    assignee: 'bulbasaur',
    status: 'blocked',
    project: 'HoHo',
    branch: BRANCH,
    dependsOn: [],
    createdAt: '2026-12-07T09:00:00.000Z',
    // The real 2098 brief carried no verbatim test result line, so a re-run merge declines on the tests gate.
    brief: `Work on ${BRANCH}; it landed through the stacked card.`,
    notes: 'bulbasaur: done sent; awaiting boss merge',
    ...(typeof cardExtra === 'function' ? cardExtra({ repo, landed }) : cardExtra)
  }]);

  const close = (passthrough = {}) => {
    const sent = patchCard({
      hiveRoot: path.join(home, 'hive'),
      id: CARD,
      status: 'done',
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

test('defect 1: a close whose own mergesAppend names a merge on the target does not re-run the merge gates', async (t) => {
  const f = await floor(t);
  const before = git(f.repo, 'rev-parse', TARGET);
  assert.notEqual(git(f.repo, 'merge-base', f.tip, TARGET), f.tip, 'fixture: the branch tip is not an ancestor of the target');

  const res = f.close({ mergesAppend: { sha: f.landed.slice(0, 9), repo: f.repo, target: TARGET } });

  assert.equal(res.outcome, 'applied', JSON.stringify(res));
  assert.equal(f.rows('auto-merge-decline').length, 0, `no merge gate ran: ${JSON.stringify(f.rows('auto-merge-decline'))}`);
  assert.equal(git(f.repo, 'rev-parse', TARGET), before, 'the target did not move');
  const card = f.cardNow();
  assert.equal(card.status, 'done');
  assert.ok((card.merges ?? []).some((m) => m.sha === f.landed.slice(0, 9)), JSON.stringify(card.merges));
});

test('defect 2: a GT close the ledger applied answers ok with the decline as a note, never ok:false', async (t) => {
  const f = await floor(t);

  const res = f.close();

  assert.equal(f.cardNow().status, 'done', 'the close applied');
  assert.equal(f.rows('auto-merge-decline').length, 1, 'the merge at close declined');
  assert.equal(res.outcome, 'applied', JSON.stringify(res));
  assert.match(res.note ?? '', /merge declined/, JSON.stringify(res));
});

test('review 12-09: a close attesting an older target sha that holds none of the branch still runs the merge', async (t) => {
  const f = await floor(t);
  const unrelated = git(f.repo, 'rev-parse', `${TARGET}~3`);

  const res = f.close({ mergesAppend: { sha: unrelated.slice(0, 9), repo: f.repo, target: TARGET } });

  assert.equal(res.outcome, 'applied', JSON.stringify(res));
  assert.equal(f.rows('auto-merge-decline').length, 1, 'the merge gates ran: the attested sha is not this branch landing');
});

test('review 12-09: a merge link the card held before the close is not the close attestation (card 2049)', async (t) => {
  const f = await floor(t, ({ repo, landed }) => ({ merges: [{ sha: landed.slice(0, 9), repo, target: TARGET }] }));

  const res = f.close();

  assert.equal(res.outcome, 'applied', JSON.stringify(res));
  assert.equal(f.rows('auto-merge-decline').length, 1, 'the merge gates ran: only the close patch attests');
});
