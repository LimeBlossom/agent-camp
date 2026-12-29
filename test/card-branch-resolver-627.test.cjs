'use strict';
// Card task-20261222075626-627: the visual verdict, the merge and finish_card resolve one card branch. It may be a rescue
// branch or a former worker's, checked out in the worker's own card worktree, or the branch under open review.
require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { typedMergeBranch, handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { finishCard } = loadTs('src/main/workerTools.ts');
const { visualSourceForCard } = loadTs('src/main/visualSource.ts');
const { cloneFolder } = loadTs('src/main/cardClone.ts');

const ID = 'c627';
const WORKER = 'grookey-1';
const PAST = '2026-12-20T10:00:00Z';
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_DATE: PAST, GIT_COMMITTER_DATE: PAST }
}).trim();
const roster = [
  { id: WORKER, name: 'Grookey' }, { id: 'bulbasaur-1', name: 'Bulbasaur' }, { id: 'squirtle-1', name: 'Squirtle' },
  { id: 'tepig-1', name: 'Tepig' }, { id: 'charmander-1', name: 'Charmander' }
];

/** A repo on master, a hive with one card, and helpers to add branches and the worker's card worktree. */
function floor(t, card = {}, extraCards = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-627-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'game');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const hiveDir = path.join(root, 'hive');
  const agents = { boss: { id: 'boss', name: 'Boss', isGod: true }, snivy: { id: 'snivy', name: 'Snivy', role: 'Visual Taste Expert, Image Verification' } };
  for (const a of roster) agents[a.id] = a;
  for (const id of Object.keys(agents)) {
    for (const sub of ['inbox', 'outbox/.sent', 'outbox/.receipts']) fs.mkdirSync(path.join(hiveDir, 'agents', id, sub), { recursive: true });
  }
  fs.writeFileSync(path.join(hiveDir, 'registry.json'), JSON.stringify({ godId: 'boss', agents }));
  fs.writeFileSync(path.join(hiveDir, 'projects.json'), JSON.stringify([{ name: 'Game', repo, base: 'master' }]));
  const ledger = path.join(hiveDir, 'tasks.json');
  const base = { id: ID, title: 'Look', status: 'doing', kind: 'code', assignee: WORKER, assignment: 'direct', priority: 'high', project: 'Game' };
  fs.writeFileSync(ledger, JSON.stringify({ tasks: [{ ...base, ...card }, ...extraCards] }));
  const hive = new HiveManager(() => root);

  /** A branch one commit ahead of `from`; returns its tip. */
  const branch = (name, from = 'master') => {
    git(repo, 'checkout', '-q', '-b', name, from);
    fs.writeFileSync(path.join(repo, name.replace(/\W+/g, '-') + '.txt'), name);
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', name);
    const tip = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', 'master');
    return tip;
  };
  const cardWorktree = (name, worker = WORKER) => {
    const dir = path.join(root, 'scratch', worker, cloneFolder(repo, ID));
    git(repo, 'worktree', 'add', '-q', dir, name);
    return dir;
  };
  const verdict = (head) => {
    const img = path.join(root, 'still.png');
    fs.writeFileSync(img, 'png');
    const receiptId = 'rcpt-' + head.slice(0, 8);
    fs.writeFileSync(path.join(hiveDir, 'agents', 'snivy', 'outbox', receiptId + '.json'), JSON.stringify({
      to: 'harness', act: 'visual-verdict', receiptId,
      body: { id: ID, verdict: 'PASS', head, imagePath: img, question: 'Does it read?', depicts: 'none: flame effect' }
    }));
    hive.routeOnce();
    return JSON.parse(fs.readFileSync(path.join(hiveDir, 'agents', 'snivy', 'outbox', '.receipts', receiptId + '.json'), 'utf8'));
  };
  const read = () => JSON.parse(fs.readFileSync(ledger, 'utf8')).tasks.find((c) => c.id === ID);
  return { root, repo, hiveDir, hive, branch, cardWorktree, verdict, read, card: { ...base, ...card } };
}

const applied = (f, head) => {
  const receipt = f.verdict(head);
  assert.equal(receipt.outcome, 'applied', JSON.stringify(receipt));
  assert.equal(f.read().visualVerdict.head, head);
};

test('a card resumed on a rescue branch: the verdict records and the merge resolves the same branch', (t) => {
  const f = floor(t);
  const stale = `squirtle/${ID}`;
  f.branch(stale);
  f.branch(`rescue/${ID}/bulbasaur-older`);
  const rescue = `rescue/${ID}/bulbasaur-muek49ok-436f925`;
  const tip = f.branch(rescue);
  f.cardWorktree(rescue);
  applied(f, tip);
  assert.equal(typedMergeBranch(f.repo, f.card, WORKER, roster), rescue);
});

test('a head that is not the tip of the checked-out branch is refused', (t) => {
  const f = floor(t);
  const old = f.branch(`squirtle/${ID}`);
  f.branch(`rescue/${ID}/a`);
  f.cardWorktree(`rescue/${ID}/a`);
  const receipt = f.verdict(old);
  assert.equal(receipt.outcome, 'refused');
  assert.match(receipt.reason, /does not match current branch tip/);
});

test('several rescue branches and no card worktree: none is picked by name', (t) => {
  const f = floor(t);
  f.branch(`rescue/${ID}/a`);
  f.branch(`rescue/${ID}/b`);
  assert.equal(typedMergeBranch(f.repo, f.card, WORKER, roster), null);
});

test('a stale former-worker branch in the card fields does not beat the branch the worker is on', (t) => {
  const rescue = `rescue/${ID}/a`;
  const f = floor(t, { branch: `squirtle/${ID}`, testsReady: { branch: `squirtle/${ID}` } });
  f.branch(`squirtle/${ID}`);
  const tip = f.branch(rescue);
  f.cardWorktree(rescue);
  assert.equal(typedMergeBranch(f.repo, f.card, WORKER, roster), rescue);
  applied(f, tip);
});

test('newer work stacked on a declared branch wins over it', (t) => {
  const rescue = `rescue/${ID}/a`;
  const f = floor(t, { resolvedBranch: `grookey/${ID}` });
  f.branch(`grookey/${ID}`);
  const tip = f.branch(rescue, `grookey/${ID}`);
  f.cardWorktree(rescue);
  assert.equal(typedMergeBranch(f.repo, f.card, WORKER, roster), rescue);
  applied(f, tip);
});

test('a taken-over card resolves the former worker branch its new worker is on', (t) => {
  const name = `charmander/${ID}`;
  const f = floor(t);
  f.branch(`tepig/${ID}`);
  const tip = f.branch(name);
  f.cardWorktree(name);
  applied(f, tip);
  assert.equal(typedMergeBranch(f.repo, f.card, WORKER, roster), name);
});

test('a pool card worked by several workers resolves testsReady.branch', (t) => {
  const name = `tepig/${ID}`;
  const f = floor(t, { assignee: 'bulbasaur-1', assignment: 'pool', testsReady: { branch: name } });
  const tip = f.branch(name);
  f.branch(`squirtle/${ID}`);
  applied(f, tip);
});

test('a handed-off card with no assignee resolves the branch its last worker handed off', (t) => {
  const name = `bulbasaur/${ID}`;
  const f = floor(t, { assignee: '', status: 'blocked', assignment: 'pool', handedOff: { by: 'bulbasaur-1', at: PAST } });
  const tip = f.branch(name);
  f.branch(`squirtle/${ID}`);
  applied(f, tip);
});

test('a card in code review with no assignee and no branch resolves the open review branch', (t) => {
  const name = `charmander/${ID}`;
  const review = { id: 'rv1', title: 'Review', status: 'doing', reviewOf: { card: ID, branch: name, round: 1, findings: [] } };
  const f = floor(t, { assignee: '', status: 'blocked', review: { by: 'snivy', requestedAt: PAST, reviewCard: 'rv1' } }, [review]);
  const tip = f.branch(name);
  f.branch(`squirtle/${ID}`);
  f.branch(`tepig/${ID}`);
  applied(f, tip);
});

test('the branch the review accepted, still at that head, resolves whatever name it carries', (t) => {
  const name = `bulbasaur/${ID}`;
  const f = floor(t);
  const tip = f.branch(name);
  f.branch(`tepig/${ID}`);
  const card = { ...f.card, branch: name, reviewPassed: { branch: name, head: tip } };
  assert.equal(typedMergeBranch(f.repo, card, 'charmander-1', roster), name);
});

test('a refusal over a branch skipped as another worker\'s does not say it is missing', (t) => {
  const name = 'bulbasaur/old-round';
  const f = floor(t, { branch: name });
  f.branch(name);
  f.branch(`bulbasaur/${ID}`);
  f.branch(`tepig/${ID}`); // two former-worker branches and the field names neither
  const msg = { from: WORKER, to: 'boss', act: 'done', cardId: ID, subject: 'done ' + ID, body: 'done' };
  const result = handleHarnessFfMerge(WORKER, msg, [f.card], { repos: { Game: f.repo }, bases: { Game: 'master' } }, roster);
  assert.equal(result.kind, 'refused', JSON.stringify(result));
  assert.doesNotMatch(result.reason, /does not exist/);
  assert.match(result.reason, new RegExp(`${name}.*another worker`));
});

// Send-back 2: the worker whose folder holds the card's branch need not be the one the pick is made for.
for (const [title, card, folder] of [
  ['a reassigned card: the former worker\'s folder holds the branch', { assignee: 'bulbasaur-1' }, WORKER],
  ['another worker\'s folder holds the branch', { assignee: WORKER }, 'bulbasaur-1'],
  ['the done under review came from the folder\'s worker, not the assignee', { assignee: 'bulbasaur-1', review: { done: { from: WORKER } } }, WORKER],
  ['no assignee and no author', { assignee: undefined }, WORKER]
]) {
  test(`${title}: the verdict records on the branch the merge picks`, (t) => {
    const f = floor(t, card);
    f.branch(`rescue/${ID}/older`);
    f.branch(`squirtle/${ID}`);
    const rescue = `rescue/${ID}/bulbasaur-muek49ok-436f925`;
    const tip = f.branch(rescue);
    f.cardWorktree(rescue, folder);
    for (const sender of [WORKER, 'bulbasaur-1']) assert.equal(typedMergeBranch(f.repo, f.card, sender, roster), rescue, sender);
    applied(f, tip);
  });
}

test('two other workers\' folders on different card branches: neither is picked', (t) => {
  const f = floor(t, { assignee: 'tepig-1' });
  for (const [worker, name] of [[WORKER, `rescue/${ID}/a`], ['bulbasaur-1', `rescue/${ID}/b`]]) {
    f.branch(name);
    f.cardWorktree(name, worker);
  }
  assert.equal(typedMergeBranch(f.repo, f.card, 'tepig-1', roster), null);
});

test('another worker\'s folder never beats the pick\'s own worker or a card field', (t) => {
  const mine = `grookey/${ID}`;
  const f = floor(t);
  f.branch(mine);
  f.branch(`rescue/${ID}/a`);
  f.cardWorktree(`rescue/${ID}/a`, 'squirtle-1');
  assert.equal(typedMergeBranch(f.repo, f.card, WORKER, roster), mine);
  // A field naming work the folder's branch does not contain keeps the pick off that folder.
  assert.equal(typedMergeBranch(f.repo, { id: ID, resolvedBranch: mine }, 'tepig-1', roster), mine);
});

/** finishCard for the card's worker from `cwd`, with the harness answering each patch; returns what it sent. */
async function finish(t, f, cwd, agentId = WORKER) {
  const outbox = path.join(f.hiveDir, 'agents', agentId, 'outbox');
  const seen = [];
  const timer = setInterval(() => {
    for (const file of fs.readdirSync(outbox).filter((n) => n.includes('patch-'))) {
      const payload = JSON.parse(fs.readFileSync(path.join(outbox, file), 'utf8'));
      fs.unlinkSync(path.join(outbox, file));
      seen.push(payload);
      fs.writeFileSync(path.join(outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'applied', id: payload.body.id, card: payload.body }));
    }
  }, 5);
  t.after(() => clearInterval(timer));
  const res = await finishCard({ cardId: ID, brief: 'b', summary: 's', uncovered: [] }, { hiveRoot: f.hiveDir, agentId, cwd }, { timeoutMs: 1500, pollMs: 5, graceMs: 50 });
  return { res, ready: seen[0]?.body.testsReady };
}

test('finish_card binds the branch the merge would take, not a former worker branch in the card field', async (t) => {
  const mine = `charmander/${ID}`;
  const f = floor(t, { branch: `bulbasaur/${ID}`, assignee: 'charmander-1' });
  f.branch(`bulbasaur/${ID}`);
  const tip = f.branch(mine);
  const { res, ready } = await finish(t, f, f.cardWorktree(mine, 'charmander-1'), 'charmander-1');
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(ready.branch, mine);
  assert.equal(ready.head, tip);
});

test('a recorded branch that already landed and an unmerged testsReady branch: the verdict takes the one the merge takes', (t) => {
  const done = `grookey/${ID}`;
  const rescue = `rescue/${ID}/a`;
  const f = floor(t, { resolvedBranch: done, testsReady: { branch: rescue } });
  f.branch(done);
  git(f.repo, 'merge', '-q', '--ff-only', done);
  const tip = f.branch(rescue);
  applied(f, tip);
  const msg = { from: WORKER, to: 'boss', act: 'done', cardId: ID, subject: 'done ' + ID, body: 'done' };
  const merge = handleHarnessFfMerge(WORKER, msg, [f.read()], { repos: { Game: f.repo }, bases: { Game: 'master' } }, roster);
  assert.equal(merge.branch, rescue, JSON.stringify(merge));
});

test('finish_card binds the checked-out rescue branch stacked on the testsReady branch', async (t) => {
  const named = `grookey/${ID}`;
  const rescue = `rescue/${ID}/a`;
  const f = floor(t, { testsReady: { branch: named } });
  f.branch(named);
  const tip = f.branch(rescue, named);
  const { res, ready } = await finish(t, f, f.cardWorktree(rescue));
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(ready.branch, rescue);
  assert.equal(ready.head, tip);
});

test('finish_card stays on a fresh checked-out branch with no commit yet, whatever else holds unmerged work', async (t) => {
  const named = `grookey/${ID}`;
  const old = `rescue/${ID}/a`;
  const f = floor(t, { branch: named, resolvedBranch: old });
  git(f.repo, 'branch', named, 'master');
  f.branch(old);
  const { res, ready } = await finish(t, f, f.cardWorktree(named));
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(ready.branch, named);
});

test('finish_card moves off a landed branch still checked out to the testsReady branch that holds the work', async (t) => {
  const landed = `grookey/${ID}`;
  const work = `rescue/${ID}/a`;
  const f = floor(t, { branch: landed, testsReady: { branch: work } });
  f.branch(landed);
  git(f.repo, 'merge', '-q', '--ff-only', landed);
  f.branch(work);
  git(f.repo, 'worktree', 'add', '-q', path.join(f.root, 'scratch', WORKER, 'old'), landed);
  const { res, ready } = await finish(t, f, f.cardWorktree(work));
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(ready.branch, work);
});

test('a done on a rescue branch opens a review of that branch', (t) => {
  const rescue = `rescue/${ID}/a`;
  const f = floor(t);
  const tip = f.branch(rescue);
  f.cardWorktree(rescue);
  f.hive.ffMergeDeps = { repos: { Game: f.repo }, bases: { Game: 'master' } };
  const info = f.hive.reviewMergeInfo({ ...f.card, project: 'Game' }, { from: WORKER, subject: 'done', body: 'done' });
  assert.equal(info.branch, rescue);
  assert.equal(info.head, tip);
});

test('a card with no project keeps the recorded target when the pick differs from the recorded branch', (t) => {
  const old = `squirtle/${ID}`;
  const rescue = `rescue/${ID}/a`;
  const f = floor(t, { project: undefined });
  const head = f.branch(old);
  f.branch(rescue);
  f.cardWorktree(rescue);
  const card = { ...f.card, approveAction: { type: 'merge', repo: f.repo, worktree: f.repo, branch: old, target: 'master', head } };
  const source = visualSourceForCard(f.hive, card);
  assert.equal(source.branch, rescue);
  assert.equal(source.target, 'master', 'without it the diff rule and a carried PASS have no base to compare');
});

/** The branch each path takes for a done from the worker that names none. */
function picks(f, card = f.read()) {
  const deps = { repos: { Game: f.repo }, bases: { Game: 'master' } };
  f.hive.ffMergeDeps = deps;
  const msg = { from: WORKER, to: 'boss', act: 'done', cardId: ID, subject: 'done ' + ID, body: 'node --test: 1 passed, 0 failed' };
  // The merge lands the branch, so the other two answer first.
  const review = f.hive.reviewMergeInfo(card, msg).branch;
  const verdict = visualSourceForCard(f.hive, card)?.branch;
  const outcome = handleHarnessFfMerge(WORKER, msg, [card], deps, roster);
  return { review, verdict, merge: outcome?.branch, outcome };
}
const same = (p, branch) => assert.deepEqual([p.review, p.verdict, p.merge], [branch, branch, branch], JSON.stringify(p));

test('review, verdict and merge take the rescue branch the worker is on over an earlier done\'s record', (t) => {
  const f = floor(t, { resolvedBranch: `grookey/${ID}` });
  f.branch(`grookey/${ID}`);
  const rescue = `rescue/${ID}/bulbasaur-x`;
  const tip = f.branch(rescue);
  f.cardWorktree(rescue);
  applied(f, tip);
  same(picks(f), rescue);
});

test('review, verdict and merge keep the recorded branch when it is stacked on the one checked out', (t) => {
  const old = `rescue/${ID}/a`;
  const f = floor(t, { resolvedBranch: `grookey/${ID}` });
  f.branch(old);
  f.branch(`grookey/${ID}`, old);
  f.cardWorktree(old);
  same(picks(f), `grookey/${ID}`);
});

test('review, verdict and merge take the recorded branch when no worktree holds the card', (t) => {
  const f = floor(t, { resolvedBranch: `grookey/${ID}-work` });
  f.branch(`grookey/${ID}-work`);
  same(picks(f), `grookey/${ID}-work`);
});

test('an accepted head is what merges, not an earlier done\'s record', (t) => {
  const f = floor(t, { resolvedBranch: `grookey/${ID}` });
  f.branch(`grookey/${ID}`);
  const rescue = `rescue/${ID}/bulbasaur-x`;
  const tip = f.branch(rescue);
  const card = { ...f.read(), reviewPassed: { repo: f.repo, branch: rescue, target: 'master', head: tip } };
  same(picks(f, card), rescue);
});

test('a merge that would land a branch other than the accepted one is refused naming both', (t) => {
  const mine = `grookey/${ID}`;
  const rescue = `rescue/${ID}/bulbasaur-x`;
  const f = floor(t, { branch: mine });
  f.branch(mine);
  const tip = f.branch(rescue);
  const base = git(f.repo, 'rev-parse', 'master');
  const { outcome } = picks(f, { ...f.read(), reviewPassed: { repo: f.repo, branch: rescue, target: 'master', head: tip } });
  assert.equal(outcome.kind, 'refused', JSON.stringify(outcome));
  assert.ok(outcome.reason.includes(mine) && outcome.reason.includes(rescue), outcome.reason);
  assert.equal(git(f.repo, 'rev-parse', 'master'), base);
});

const doneMsg = (body = 'done') => ({ from: WORKER, to: 'boss', act: 'done', cardId: ID, subject: 'done ' + ID, body });
const merge = (f, msg = doneMsg()) => handleHarnessFfMerge(WORKER, msg, [f.card], { repos: { Game: f.repo }, bases: { Game: 'master' } }, roster);

test('a former worker\'s branch with nothing unmerged does not hide the one that holds the work', (t) => {
  const name = `tepig/${ID}`;
  const f = floor(t);
  f.branch(name);
  git(f.repo, 'branch', `squirtle/${ID}`, 'master');
  const result = merge(f);
  assert.equal(result.branch, name, JSON.stringify(result));
});

test('a declared branch git does not have never hides the former branches that do exist', (t) => {
  const f = floor(t, { branch: `charmander/${ID}` });
  f.branch(`bulbasaur/${ID}`);
  f.branch(`tepig/${ID}`);
  const result = merge(f);
  assert.equal(result.kind, 'refused', JSON.stringify(result));
  assert.match(result.reason, new RegExp(`bulbasaur/${ID}.*tepig/${ID}.*another worker`));
});

test('a refusal for a card with no branch field names the former branches it found', (t) => {
  const f = floor(t);
  f.branch(`bulbasaur/${ID}`);
  f.branch(`tepig/${ID}`);
  const result = merge(f, doneMsg(`Branch bulbasaur/${ID}`));
  assert.equal(result.kind, 'refused', JSON.stringify(result));
  assert.match(result.reason, new RegExp(`bulbasaur/${ID}.*tepig/${ID}.*another worker`));
});

// Card 712: a card declaring Tepig's branch, while Charmander had one for it too.
test('of several former-worker branches, the one the card declares merges', (t) => {
  const declared = `tepig/${ID}`;
  const f = floor(t, { branch: declared });
  f.branch(`charmander/${ID}`);
  f.branch(declared);
  const result = merge(f, doneMsg('# tests 1\n# pass 1\n# fail 0'));
  assert.equal(result.kind, 'passed', JSON.stringify(result));
  assert.equal(result.branch, declared, JSON.stringify(result));
});

// The one way an existing declared branch resolves nothing: a close whose work landed already. It is no refusal.
test('a close with a recorded merge and an already-merged testsReady branch is skipped, not refused', (t) => {
  const declared = `grookey/odd`;
  const f = floor(t, { testsReady: { branch: declared } });
  git(f.repo, 'branch', declared, 'master');
  const card = { ...f.card, merges: [{ repo: f.repo, target: 'master', sha: git(f.repo, 'rev-parse', 'master') }] };
  const result = handleHarnessFfMerge(WORKER, doneMsg(), [card], { repos: { Game: f.repo }, bases: { Game: 'master' } }, roster, true);
  assert.equal(result.kind, 'skipped', JSON.stringify(result));
  assert.equal(result.alreadyMerged, true);
});

test('a missing branch declared twice is named once', (t) => {
  const gone = `grookey/gone`;
  const result = merge(floor(t, { branch: gone, testsReady: { branch: gone } }));
  assert.equal(result.kind, 'refused', JSON.stringify(result));
  assert.match(result.reason, new RegExp(`^${gone} does not exist`));
});

test('the sender\'s own branch still wins over a declared former-worker branch among several', (t) => {
  const f = floor(t, { branch: `tepig/${ID}` });
  for (const name of ['charmander', 'tepig', 'grookey']) f.branch(`${name}/${ID}`);
  assert.equal(typedMergeBranch(f.repo, f.card, WORKER, roster), `grookey/${ID}`);
});

test('a refusal over several former-worker branches lists each with its head', (t) => {
  const f = floor(t);
  const heads = ['bulbasaur', 'tepig'].map((n) => [`${n}/${ID}`, f.branch(`${n}/${ID}`)]);
  const result = merge(f, doneMsg(`Branch tepig/${ID}`));
  assert.equal(result.kind, 'refused', JSON.stringify(result));
  for (const [name, head] of heads) assert.ok(result.reason.includes(`${name} @ ${head.slice(0, 8)}`), result.reason);
});
