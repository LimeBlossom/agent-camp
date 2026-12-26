'use strict';

/**
 * Card 2443: a dirty prior-holder worktree is one typed wait, the Boss resolves it in one call, and the pool does not
 * re-claim until something changed.
 *
 * Contract:
 *   - dirtyWorktreeResolution ('keep' | 'discard', null clears) is in the task-patch Boss allowlist and the patch_card
 *     schema; a non-Boss sender is refused; the notice names "patch_card" and that exact field.
 *   - A start refused for a dirty prior-holder worktree stores card.dirtyWorktreeWait {holder, path, branch, head,
 *     count, deadHolder, since}; computeWaitingOn derives { kind: 'dirty-worktree', mustAct: 'holder' | 'boss', holder,
 *     path } from it (mustAct boss for a dead holder), so isCardBlocked is true and the pool skips the card.
 *   - A recorded resolution ends the wait; hive.liftDirtyWaits() (called by runPoolPass) clears a wait whose worktree
 *     is clean or whose branch head moved, and leaves a still-dirty one. A refusal repeated for the same worktree
 *     mails once.
 *   - A start that succeeds clears dirtyWorktreeResolution and dirtyWorktreeWait. keep/discard behave as before.
 *   - The wait never holds the holder itself: assigned to it, the card is not blocked, wakes it, and it starts in its
 *     own worktree with the uncommitted files in place, whoever's name the branch carries. Commits on the card's
 *     other branches that this leaves behind are logged and named in the worker's start text.
 */

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-dirty-wait-scratch-'));
process.env.MD_HIVE_SCRATCH_ROOT = scratchRoot;
const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage, BOSS_PATCH_FIELDS } = loadTs('src/main/taskPatch.ts');
const { computeWaitingOn, isCardBlocked, waitLabel } = loadTs('src/shared/waitingOn.ts');
const { dormantWakeReason, ownedStartCards } = loadTs('src/shared/dormantWake.ts');
const { CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
const { priorAssigneeLine } = loadTs('src/main/cardClone.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const plan = (body, o = {}) => planTaskMessage({ act: 'task-patch', body, sender: 'god', isBoss: true, tasks: [{ id: 'c', title: 'C', status: 'doing', assignee: 'w', dependsOn: [] }], now: '2026-12-08T21:00:00Z', ...o });
const waitOf = (card) => computeWaitingOn(card, [card]).find((w) => w.kind === 'dirty-worktree');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-dirty-wait-'));
  t.after(() => rmTree(home));
  const hiveRoot = path.join(home, 'hive');
  const repo = path.join(home, 'repo');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'init');
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify([{ name: 'TestProj', repo, base: 'main' }]));
  return { home, hiveRoot, repo };
}
const inbox = (hiveRoot, id) => {
  const dir = path.join(hiveRoot, 'agents', id, 'inbox');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) : [];
};
const cardOf = (hive, id) => hive.tasks().tasks.find((c) => c.id === id);

// A dead holder (not in the registry) with one uncommitted file on dead-N/card-N.
async function deadHolderFixture(t, n) {
  const fx = fixture(t);
  const hive = new HiveManager(() => fx.home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: fx.home });
  await hive.ensureAgent({ id: 'w' + n, name: 'Worker' + n, provider: 'claude', cwd: path.join(fx.home, 'w') });
  const wt = path.join(scratchRoot, 'dead-' + n, 'repo');
  git(fx.repo, 'worktree', 'add', '-b', 'dead-' + n + '/card-' + n, wt, 'main');
  fs.writeFileSync(path.join(wt, 'junk.txt'), 'leftover\n');
  fs.writeFileSync(path.join(fx.hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'card-' + n, title: 'T', status: 'doing', project: 'TestProj', assignee: 'w' + n }] }));
  return { ...fx, hive, wt, id: 'card-' + n, meta: () => hive.registry().agents['w' + n] };
}

test('the Boss records keep, discard or null; anything else and any non-Boss sender are refused', () => {
  for (const v of ['keep', 'discard', null]) {
    const p = plan({ id: 'c', dirtyWorktreeResolution: v });
    assert.equal(p.ok, true, String(v));
    assert.equal(p.patch.dirtyWorktreeResolution, v);
  }
  assert.equal(plan({ id: 'c', dirtyWorktreeResolution: 'maybe' }).ok, false);
  const worker = plan({ id: 'c', dirtyWorktreeResolution: 'keep' }, { sender: 'w', isBoss: false });
  assert.equal(worker.ok, false);
  assert.match(worker.reason, /not allowed/);
});

test('the patch_card tool schema carries the field as keep | discard | null', () => {
  assert.ok(BOSS_PATCH_FIELDS.includes('dirtyWorktreeResolution'));
  const tool = CAMP_MCP_TOOLS.find((x) => x.name === 'patch_card');
  const prop = tool.inputSchema.properties.dirtyWorktreeResolution;
  assert.ok(prop, 'patch_card schema has dirtyWorktreeResolution');
  assert.match(JSON.stringify(prop), /keep/);
  assert.match(JSON.stringify(prop), /discard/);
});

test('a dead holder refusal records a Boss-typed wait, mails the Boss once with the exact patch_card call, and blocks the card', async (t) => {
  const f = await deadHolderFixture(t, 'a1');
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  // The blocked card is no longer a start target, so a retry neither refuses again nor mails again.
  for (let i = 0; i < 2; i++) await f.hive.workerContext(f.meta(), f.hiveRoot, false).catch(() => {});
  const card = cardOf(f.hive, f.id);
  const wait = waitOf(card);
  assert.ok(wait, 'typed dirty-worktree wait on the card');
  assert.equal(wait.mustAct, 'boss');
  assert.equal(wait.path, f.wt);
  assert.equal(isCardBlocked(card, [card]), true, 'blocked, so the pool skips it');
  assert.equal(waitLabel(wait), 'dirty-worktree (Boss must record keep or discard)');
  const mails = inbox(f.hiveRoot, 'god');
  assert.equal(mails.length, 1, 'one mail, not one per retry');
  assert.match(mails[0].body, /patch_card/);
  assert.match(mails[0].body, /dirtyWorktreeResolution/);
  assert.ok(BOSS_PATCH_FIELDS.includes('dirtyWorktreeResolution'), 'the field the notice names is a real one');
});

test('a holder refusal names the holder as the one who must act', async (t) => {
  const fx = fixture(t);
  const hive = new HiveManager(() => fx.home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: fx.home });
  await hive.ensureAgent({ id: 'a1', name: 'Alpha', provider: 'claude', cwd: path.join(fx.home, 'a1') });
  await hive.ensureAgent({ id: 'a2', name: 'Beta', provider: 'claude', cwd: path.join(fx.home, 'a2') });
  const wt = path.join(scratchRoot, 'a1', 'repo-w');
  git(fx.repo, 'worktree', 'add', '-b', 'a1/card-h', wt, 'main');
  fs.writeFileSync(path.join(wt, 'r.txt'), 'x\n');
  git(wt, 'add', 'r.txt');
  git(wt, 'commit', '-m', 'red');
  const head = git(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(wt, 'wip.txt'), 'uncommitted\n');
  fs.writeFileSync(path.join(fx.hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'card-h', title: 'T', status: 'doing', project: 'TestProj', assignee: 'a2', testsReady: { branch: 'a1/card-h', worktree: wt, head, then: 'implement', declaredAt: new Date().toISOString() } }] }));
  hive.isLive = (id) => id === 'a1';
  hive.agentAtRestSource = () => true;
  await assert.rejects(() => hive.workerContext(hive.registry().agents.a2, fx.hiveRoot, false), /uncommitted files/);
  const wait = waitOf(cardOf(hive, 'card-h'));
  assert.ok(wait);
  assert.equal(wait.mustAct, 'holder');
  assert.match(wait.holder, /a1/);
  assert.deepEqual(ownedStartCards('a2', [cardOf(hive, 'card-h')])[0].waitingOn, [`dirty-worktree (${wait.holder} must commit)`], 'the start prompt names who must act');
});

test('a clean worktree with an unchanged head lifts the wait, so the pool can claim the card again', async (t) => {
  const f = await deadHolderFixture(t, 'e1');
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  const head = git(f.wt, 'rev-parse', 'HEAD');
  await f.hive.liftDirtyWaits();
  let card = cardOf(f.hive, f.id);
  assert.ok(waitOf(card), 'still dirty: the wait stands');
  assert.equal(isCardBlocked(card, [card]), true, 'the next pool tick skips it');
  fs.unlinkSync(path.join(f.wt, 'junk.txt'));
  await f.hive.liftDirtyWaits();
  assert.equal(git(f.wt, 'rev-parse', 'HEAD'), head, 'head unchanged: the lift is from the clean tree alone');
  card = cardOf(f.hive, f.id);
  assert.equal(waitOf(card), undefined, 'clean worktree lifts the wait');
  assert.equal(card.dirtyWorktreeWait, undefined);
  assert.equal(isCardBlocked(card, [card]), false, 'unblocked, so the pool claims it again');
});

test('a moved branch head lifts the wait', async (t) => {
  const f = await deadHolderFixture(t, 'b1');
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  await f.hive.liftDirtyWaits();
  assert.ok(waitOf(cardOf(f.hive, f.id)), 'nothing changed: the wait stands');
  git(f.wt, 'add', 'junk.txt');
  git(f.wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'move head');
  fs.writeFileSync(path.join(f.wt, 'more.txt'), 'still dirty\n');
  await f.hive.liftDirtyWaits();
  assert.equal(waitOf(cardOf(f.hive, f.id)), undefined, 'head moved');
});

test('a recorded resolution ends the wait; keep keeps the files, then the start clears the field and the wait', async (t) => {
  const f = await deadHolderFixture(t, 'c1');
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  f.hive.patchTask(f.id, { dirtyWorktreeResolution: 'keep' });
  assert.equal(waitOf(cardOf(f.hive, f.id)), undefined, 'a resolution ends the wait');
  const ctx = await f.hive.workerContext(f.meta(), f.hiveRoot, false);
  assert.ok(ctx.cwd);
  assert.equal(fs.existsSync(path.join(f.wt, 'junk.txt')), true, 'keep keeps the files');
  const after = cardOf(f.hive, f.id);
  assert.equal(after.dirtyWorktreeResolution, undefined, 'the resolution clears once the start succeeded');
  assert.equal(after.dirtyWorktreeWait, undefined);
});

test('discard clears the uncommitted files, then the start clears the field', async (t) => {
  const f = await deadHolderFixture(t, 'd1');
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  f.hive.patchTask(f.id, { dirtyWorktreeResolution: 'discard' });
  const ctx = await f.hive.workerContext(f.meta(), f.hiveRoot, false);
  assert.ok(ctx.cwd);
  // The dead holder's folder then moves to the claimant, clean.
  assert.equal(fs.existsSync(path.join(f.wt, 'junk.txt')), false, 'discard clears the uncommitted file');
  assert.equal(fs.existsSync(path.join(ctx.cwd, 'junk.txt')), false);
  assert.match(git(f.repo, 'for-each-ref', '--format=%(refname)', 'refs/camp-discard'), /refs/, 'a copy is saved');
  assert.equal(cardOf(f.hive, f.id).dirtyWorktreeResolution, undefined);
});

const dirtyCard = (over, wait) => ({ id: 'card-s', title: 'T', status: 'todo', project: 'TestProj', dependsOn: [], ...over, dirtyWorktreeWait: { holder: 'a1', path: '/wt/s', branch: 'bulbasaur/card-s', count: 1, deadHolder: false, since: '2026-12-22T11:18:48Z', ...wait } });

for (const deadHolder of [false, true]) {
  test(`a dirty worktree does not block the card assigned to its holder, and wakes it (deadHolder ${deadHolder})`, () => {
    const card = dirtyCard({ assignee: 'a1' }, { deadHolder });
    assert.equal(waitOf(card), undefined);
    assert.equal(isCardBlocked(card, [card]), false);
    assert.deepEqual(dormantWakeReason('a1', [card], []), { taskIds: ['card-s'], messageIds: [] });
  });
}

test('a dirty worktree still blocks a card assigned to another worker, and an unassigned pool card', () => {
  const other = dirtyCard({ assignee: 'a2' });
  assert.equal(isCardBlocked(other, [other]), true);
  assert.equal(dormantWakeReason('a2', [other], []), null);
  const pool = dirtyCard({ assignment: 'pool' });
  assert.equal(isCardBlocked(pool, [pool]), true);
  const nameless = dirtyCard({ assignee: '' }, { holder: '' });
  assert.equal(isCardBlocked(nameless, [nameless]), true, 'an empty holder is nobody, not the empty assignee');
});

/** Card `id` assigned to `agentId` (named Alpha), carrying a recorded wait on that agent's own worktree, named as the card's folder. */
async function holderFixture(t, agentId, id) {
  const fx = fixture(t);
  const hive = new HiveManager(() => fx.home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: fx.home });
  await hive.ensureAgent({ id: agentId, name: 'Alpha', provider: 'claude', cwd: path.join(fx.home, agentId) });
  const wt = path.join(scratchRoot, agentId, `repo-${id}`);
  const branch = `bulbasaur/${id}`;
  git(fx.repo, 'worktree', 'add', '-b', branch, wt, 'main');
  const writeCard = () => fs.writeFileSync(path.join(fx.hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [
    dirtyCard({ id, assignee: agentId }, { holder: agentId, path: wt, branch, head: git(wt, 'rev-parse', 'HEAD'), deadHolder: true })
  ] }));
  return { ...fx, hive, wt, branch, writeCard, start: () => hive.workerContext(hive.registry().agents[agentId], fx.hiveRoot, false) };
}
const assertStartedOnItsFiles = (f, id, ctx) => {
  assert.equal(ctx.cwd, fs.realpathSync(f.wt));
  assert.equal(fs.readFileSync(path.join(f.wt, 'wip.txt'), 'utf8'), 'uncommitted\n');
  assert.match(git(f.wt, 'status', '--porcelain'), /\?\? wip\.txt/, 'still uncommitted, not parked in a commit');
  assert.equal(cardOf(f.hive, id).dirtyWorktreeWait, undefined, 'the start clears the wait');
};

test('the holder starts on a commitless branch carrying another worker\'s name with its uncommitted files in place', async (t) => {
  const f = await holderFixture(t, 'h1', 'card-n');
  fs.writeFileSync(path.join(f.wt, 'wip.txt'), 'uncommitted\n');
  f.writeCard();
  assertStartedOnItsFiles(f, 'card-n', await f.start());
  assert.equal(git(f.wt, 'rev-parse', '--abbrev-ref', 'HEAD'), f.branch);
});

test('the holder stays on the branch with its uncommitted files when another branch of the card has commits', async (t) => {
  const f = await holderFixture(t, 'h2', 'card-m');
  const tmp = path.join(f.home, 'tmp-wt');
  git(f.repo, 'worktree', 'add', '-b', 'beta/card-m', tmp, 'main');
  fs.writeFileSync(path.join(tmp, 'beta.txt'), 'beta\n');
  git(tmp, 'add', 'beta.txt');
  git(tmp, 'commit', '-m', 'beta work');
  git(f.repo, 'worktree', 'remove', tmp);
  fs.writeFileSync(path.join(f.wt, 'wip.txt'), 'uncommitted\n');
  f.writeCard();
  const logged = [];
  const appendLog = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (event) => { logged.push(event); appendLog(event); };
  const ctx = await f.start();
  assertStartedOnItsFiles(f, 'card-m', ctx);
  assert.equal(git(f.wt, 'rev-parse', '--abbrev-ref', 'HEAD'), f.branch);
  assert.deepEqual(ctx.otherBranches, ['beta/card-m'], 'the commits its branch lacks are reported');
  const row = logged.find((e) => e.kind === 'card-clone-other-branches');
  assert.deepEqual([row?.card, row?.branch, row?.others], ['card-m', f.branch, ['beta/card-m']]);
  const { seat } = f.hive.workerPack(f.hive.registry().agents.h2, f.hive.agentDir('h2'), f.hiveRoot, {}, 'TOOLS', ctx, true);
  assert.match(seat, /OTHER BRANCHES OF THIS CARD: beta\/card-m /);
  const prep = await f.hive.prepareResidentCard('h2');
  assert.match(prep.branchNote ?? '', /beta\/card-m/, 'a resident worker is told too');
});

test('a prior assignee whose commits are not on the holder\'s branch is not said to be on it', async (t) => {
  const f = await holderFixture(t, 'h5', 'card-p');
  const theirs = path.join(scratchRoot, 'beta-p', 'repo');
  git(f.repo, 'worktree', 'add', '-b', 'beta/card-p', theirs, 'main');
  fs.writeFileSync(path.join(theirs, 'beta.txt'), 'beta\n');
  git(theirs, 'add', 'beta.txt');
  git(theirs, 'commit', '-m', 'beta work');
  fs.writeFileSync(path.join(f.wt, 'wip.txt'), 'uncommitted\n');
  f.writeCard();
  const apart = await f.start();
  assertStartedOnItsFiles(f, 'card-p', apart);
  assert.deepEqual(apart.prior, { holder: 'beta-p', branch: 'beta/card-p', apart: true });
  assert.match(priorAssigneeLine(apart.prior), /not merged into yours/);
  assert.doesNotMatch(priorAssigneeLine(apart.prior), /are on your branch/);

  git(f.wt, 'merge', '--ff-only', 'beta/card-p');
  const merged = await f.start();
  assert.deepEqual(merged.prior, { holder: 'beta-p', branch: 'beta/card-p' });
  assert.match(priorAssigneeLine(merged.prior), /are on your branch/);
  assert.equal(merged.otherBranches, undefined, 'nothing is missing once the branch has the commits');
});

test('the holder on a detached HEAD at the card branch\'s tip is attached with its uncommitted files in place', async (t) => {
  const f = await holderFixture(t, 'h3', 'card-t');
  fs.writeFileSync(path.join(f.wt, 'done.txt'), 'done\n');
  git(f.wt, 'add', 'done.txt');
  git(f.wt, 'commit', '-m', 'work');
  git(f.wt, 'switch', '--detach');
  fs.writeFileSync(path.join(f.wt, 'wip.txt'), 'uncommitted\n');
  f.writeCard();
  assertStartedOnItsFiles(f, 'card-t', await f.start());
  assert.equal(git(f.wt, 'rev-parse', '--abbrev-ref', 'HEAD'), f.branch);
});

test('a holder refused over another worker\'s dirty worktree gets a wait on that worker, so it is not woken in a loop', async (t) => {
  // The claimant's own folder holds no work (clean, on a commitless branch), so it does not excuse the other holder.
  const f = await holderFixture(t, 'h4', 'card-r');
  const theirs = path.join(scratchRoot, 'dead-r', 'repo');
  git(f.repo, 'worktree', 'add', '-b', 'dead-r/card-r', theirs, 'main');
  fs.writeFileSync(path.join(theirs, 'junk.txt'), 'leftover\n');
  f.writeCard();
  await assert.rejects(f.start, /uncommitted files/);
  const card = cardOf(f.hive, 'card-r');
  assert.equal(waitOf(card)?.holder, 'dead-r');
  assert.equal(dormantWakeReason('h4', [card], []), null);
  assert.ok(fs.existsSync(path.join(theirs, 'junk.txt')));
});

test('the holder stays on a commitless later round of the card (-c2) that its worktree holds with uncommitted files', async (t) => {
  const f = await holderFixture(t, 'h6', 'card-q');
  git(f.wt, 'switch', '-q', '-c', 'alpha/card-q-c2');
  fs.writeFileSync(path.join(f.wt, 'wip.txt'), 'uncommitted\n');
  f.writeCard();
  const file = path.join(f.hiveRoot, 'tasks.json');
  const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
  ledger.tasks[0].brief = 'Continue on alpha/card-q-c2.';
  fs.writeFileSync(file, JSON.stringify(ledger));
  assertStartedOnItsFiles(f, 'card-q', await f.start());
  assert.equal(git(f.wt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'alpha/card-q-c2');
});

for (const [agent, card, brief] of [['h7', 'card-r', 'Continue on bulbasaur/card-r-c2.'], ['h8', 'card-u', '']]) {
  test(`the holder stays on a later round of the card under another worker's name (${brief ? 'named in the brief' : 'not named'})`, async (t) => {
    const f = await holderFixture(t, agent, card);
    git(f.wt, 'switch', '-q', '-c', `bulbasaur/${card}-c2`);
    fs.writeFileSync(path.join(f.wt, 'wip.txt'), 'uncommitted\n');
    f.writeCard();
    const file = path.join(f.hiveRoot, 'tasks.json');
    const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
    ledger.tasks[0].brief = brief;
    fs.writeFileSync(file, JSON.stringify(ledger));
    assertStartedOnItsFiles(f, card, await f.start());
    assert.equal(git(f.wt, 'rev-parse', '--abbrev-ref', 'HEAD'), `bulbasaur/${card}-c2`);
  });
}

test('the branch the holder has dirty beats a testsReady branch that is ahead of it', async (t) => {
  const f = await holderFixture(t, 'h9', 'card-y');
  const tmp = path.join(f.home, 'tmp-wt');
  git(f.repo, 'worktree', 'add', '-b', 'beta/card-y', tmp, 'main');
  fs.writeFileSync(path.join(tmp, 'beta.txt'), 'beta\n');
  git(tmp, 'add', 'beta.txt');
  git(tmp, 'commit', '-m', 'beta tests');
  git(f.repo, 'worktree', 'remove', tmp);
  fs.writeFileSync(path.join(f.wt, 'wip.txt'), 'uncommitted\n');
  f.writeCard();
  const file = path.join(f.hiveRoot, 'tasks.json');
  const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
  ledger.tasks[0].testsReady = { branch: 'beta/card-y' };
  fs.writeFileSync(file, JSON.stringify(ledger));
  const ctx = await f.start();
  assertStartedOnItsFiles(f, 'card-y', ctx);
  assert.equal(git(f.wt, 'rev-parse', '--abbrev-ref', 'HEAD'), f.branch);
  assert.deepEqual(ctx.otherBranches, ['beta/card-y'], 'the tests commits are reported');
});

test('runPoolPass lifts dirty-worktree waits before it plans a claim', () => {
  const src = indexSource();
  const pass = src.slice(src.indexOf('function runPoolPass()'));
  assert.match(pass.slice(0, pass.indexOf('\n}\n')), /liftDirtyWaits\(/);
});
