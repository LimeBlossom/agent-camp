'use strict';

// The Boss closes a card whose branch it merged, or is about to merge, by hand. The
// close-time gate re-run must not mail the worker to rebuild a card that is already closed.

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

const CARD = 'camp-close-after-hand-merge';
const BRANCH = `bulbasaur/${CARD}`;

function git(repo, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args],
    { encoding: 'utf8' }
  ).trim();
}

async function floor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-close-hand-merge-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  const wt = path.join(root, 'worker-wt');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');

  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  fs.writeFileSync(path.join(wt, 'fix.txt'), 'fix\n');
  git(wt, 'add', 'fix.txt');
  git(wt, 'commit', '-qm', 'fix: the thing');
  const tip = git(wt, 'rev-parse', 'HEAD');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD,
    title: 'Close after a hand merge',
    assignee: 'bulbasaur',
    status: 'blocked',
    project: 'PokeCamp', tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' },
    dependsOn: [],
    branch: BRANCH,
    steps: [{ title: 'work', kind: 'code' }],
    createdAt: '2026-11-22T03:00:00.000Z',
    // No verbatim test line: the close body carries only brief, notes and result.
    brief: `Branch ${BRANCH} @ ${tip} (worktree ${wt}), base lime/local ${base}.`,
    notes: '11-22 bulbasaur: ready; awaiting boss merge'
  }]);

  const close = async () => {
    const res = patchCard({
      hiveRoot: path.join(home, 'hive'),
      id: CARD,
      status: 'done',
      tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' },
      outboxDir: path.join(home, 'hive', 'agents', 'god', 'outbox')
    });
    assert.equal(res.ok, true, res.error);
    await hive.routeSettled();
  };
  const mergeRows = () => hive.logTail(500).filter((r) => typeof r.kind === 'string' && r.kind.startsWith('auto-merge') && r.kind !== 'auto-merge-closeout' && r.id === CARD);
  // Card 2478: a rebuild request is a card move (its note), never mail; both count so a stray mail still fails.
  const rebuildMail = () => [...hive.inbox('bulbasaur').filter((m) => /Rebuild on top/.test(m.subject || '')),
    ...hive.tasks().tasks.filter((c) => c.status === 'todo' && /Rebuild on top/i.test(String(c.notes || '')))];

  return { home, repo, wt, base, tip, hive, close, mergeRows, rebuildMail };
}

test('closing a card whose branch the Boss already fast-forwarded sends no rebuild mail', async (t) => {
  const f = await floor(t);
  git(f.repo, 'merge', '-q', '--ff-only', BRANCH);

  await f.close();

  assert.deepEqual(f.rebuildMail(), []);
  const rows = f.mergeRows();
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].kind, 'auto-merge-skip');
  assert.match(rows[0].reason, /already (integrated into|on) lime\/local/);
});

test('closing a card whose commits the Boss cherry-picked onto the target sends no rebuild mail', async (t) => {
  const f = await floor(t);
  // Move the target first so the cherry-pick lands under a different hash.
  fs.writeFileSync(path.join(f.repo, 'other.txt'), 'other\n');
  git(f.repo, 'add', 'other.txt');
  git(f.repo, 'commit', '-qm', 'other work');
  git(f.repo, 'cherry-pick', f.tip);
  assert.notEqual(git(f.repo, 'rev-parse', 'lime/local'), f.tip);
  const target = git(f.repo, 'rev-parse', 'lime/local');

  await f.close();

  assert.deepEqual(f.rebuildMail(), []);
  const rows = f.mergeRows();
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].kind, 'auto-merge-skip');
  assert.match(rows[0].reason, /already on lime\/local/);
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), target, 'target not moved');
});

test('a close whose Camp suite cannot verify holds for the Boss: card left open, worker not mailed', async (t) => {
  // The fixture branch has no suite, so the full-suite gate declines it at close; the worker cannot fix that.
  const f = await floor(t);

  await f.close();
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();

  const rows = f.mergeRows();
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].kind, 'auto-merge-decline');
  const card = f.hive.tasks().tasks.find((c) => c.id === CARD);
  assert.notEqual(card.status, 'done', 'the close merged nothing, so the card stays open');
  assert.doesNotMatch(String(card.notes), /close reopened/);
  assert.equal(f.hive.inbox('bulbasaur').filter((m) => m.from === 'harness').length, 0);
  const toBoss = f.hive.inbox('god').filter((m) => m.from === 'harness' && /AUTO-MERGE AT CLOSE/.test(m.subject || ''));
  assert.equal(toBoss.length, 1, JSON.stringify(f.hive.inbox('god').map((m) => m.subject)));
  assert.match(toBoss[0].body, /Merge it by hand/);
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), f.base);
});

test('a merge:false close stays done and merges nothing', async (t) => {
  const f = await floor(t);
  const res = patchCard({
    hiveRoot: path.join(f.home, 'hive'), id: CARD, status: 'done', merge: false, result: 'Dropped',
    outboxDir: path.join(f.home, 'hive', 'agents', 'god', 'outbox')
  });
  assert.equal(res.ok, true, res.error);
  await f.hive.routeSettled();
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();
  assert.equal(f.hive.tasks().tasks.find((c) => c.id === CARD).status, 'done');
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), f.base);
  assert.deepEqual(f.rebuildMail(), []);
});

test('a worker done that is declined goes back to the pool for a rebuild', async (t) => {
  const f = await floor(t);
  fs.writeFileSync(path.join(f.repo, 'fix.txt'), 'conflicting work\n');
  git(f.repo, 'add', 'fix.txt');
  git(f.repo, 'commit', '-qm', 'conflicting work');
  const outbox = path.join(f.home, 'hive', 'agents', 'bulbasaur', 'outbox');
  fs.writeFileSync(path.join(outbox, 'done.json'), JSON.stringify({
    to: 'boss', act: 'done', subject: `${CARD} done`,
    body: `Branch ${BRANCH} (worktree ${f.wt})\n# tests 3\n# pass 3\n# fail 0`
  }));

  await f.hive.routeSettled();
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();

  // Card 3523: the done released the card, so the decline sends it back to the pool with the gate's reason in its notes
  // and its author preferred; no mail.
  const card = f.hive.tasks().tasks.find((c) => c.id === CARD);
  assert.equal(card.status, 'todo');
  assert.equal(card.preferredAssignee, 'bulbasaur');
  assert.match(String(card.notes), /declined/);
  assert.deepEqual(f.hive.inbox('bulbasaur').filter((m) => /Rebuild on top/.test(m.subject || '')), []);
});
