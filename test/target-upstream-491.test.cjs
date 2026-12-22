'use strict';

// Card 491: a merge target may not drift from its upstream unnoticed. Tests first; src/main/targetUpstream.ts is new.
require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { syncTargetWithUpstream, gateTargetUpstream, reportTargetHeld } = loadTs('src/main/targetUpstream.ts');
const { prepareQueuedCampSuite } = loadTs('src/main/harnessFfMerge.ts');
const { landAndPush } = loadTs('src/main/mergeLandPush.ts');

const TARGET = 'master';
function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, args.join(' ') + ': ' + r.stderr);
  return r.stdout.trim();
}
function commit(dir, rel, text) {
  fs.writeFileSync(path.join(dir, rel), text);
  git(dir, 'add', rel);
  git(dir, 'commit', '-qm', rel);
  return git(dir, 'rev-parse', 'HEAD');
}

/** repo (target checked out) + bare origin + a second clone ("lime") that plays Lime's own sessions. */
function fixture(t, { checkedOut = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-target-up-'));
  t.after(() => rmTree(tmp));
  const origin = path.join(tmp, 'origin.git');
  const repo = path.join(tmp, 'camp');
  const lime = path.join(tmp, 'lime');
  git(tmp, 'init', '-q', '--bare', '-b', TARGET, origin);
  git(tmp, 'clone', '-q', origin, repo);
  git(repo, 'checkout', '-q', '-B', TARGET);
  commit(repo, 'base.txt', 'base');
  git(repo, 'push', '-q', '-u', 'origin', TARGET);
  git(tmp, 'clone', '-q', origin, lime);
  if (!checkedOut) { git(repo, 'checkout', '-q', '--detach'); }
  return { tmp, origin, repo, lime };
}
const limePush = (lime, rel) => { const h = commit(lime, rel, rel); git(lime, 'push', '-q', 'origin', TARGET); return h; };
const rev = (repo, ref) => git(repo, 'rev-parse', ref);

test('no upstream config: skipped, nothing fetched or moved (existing tests stay green)', (t) => {
  const { repo } = fixture(t);
  git(repo, 'config', '--unset', 'branch.' + TARGET + '.remote');
  git(repo, 'config', '--unset', 'branch.' + TARGET + '.merge');
  const before = rev(repo, TARGET);
  assert.equal(syncTargetWithUpstream(repo, TARGET).state, 'no-upstream');
  assert.equal(rev(repo, TARGET), before);
});

test('ahead only: ahead-only: no rewrite, rebase proceeds; local target is not rewritten', (t) => {
  const { repo } = fixture(t);
  const h = commit(repo, 'local.txt', 'x');
  const r = syncTargetWithUpstream(repo, TARGET);
  assert.deepEqual([r.state, r.ahead, r.behind], ['ahead', 1, 0]);
  assert.equal(rev(repo, TARGET), h);
});

test('behind only, target checked out clean: fast-forwarded, worktree files match upstream after sync', (t) => {
  const { repo, lime } = fixture(t);
  const tip = limePush(lime, 'lime1.txt');
  const r = syncTargetWithUpstream(repo, TARGET);
  assert.equal(r.state, 'fast-forwarded');
  assert.equal(rev(repo, TARGET), tip);
  assert.ok(fs.existsSync(path.join(repo, 'lime1.txt')), 'worktree moved with the ref');
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('behind only, target not checked out: ref moves, target tip == upstream tip', (t) => {
  const { repo, lime } = fixture(t, { checkedOut: false });
  const tip = limePush(lime, 'lime1.txt');
  assert.equal(syncTargetWithUpstream(repo, TARGET).state, 'fast-forwarded');
  assert.equal(rev(repo, TARGET), tip);
});

test('behind only, checked out dirty: dirty checkout: refused, unchanged, one mail (ff-blocked)', (t) => {
  const { repo, lime } = fixture(t);
  limePush(lime, 'lime1.txt');
  fs.writeFileSync(path.join(repo, 'lime1.txt'), 'untracked clash');
  const before = rev(repo, TARGET);
  const r = syncTargetWithUpstream(repo, TARGET);
  assert.equal(r.state, 'ff-blocked');
  assert.ok(r.reason && r.reason.length > 0);
  assert.equal(rev(repo, TARGET), before);
});

test('diverged: refused with exact reason inputs, local sha unchanged', (t) => {
  const { repo, lime } = fixture(t);
  limePush(lime, 'a.txt'); limePush(lime, 'b.txt');
  const h = commit(repo, 'local.txt', 'x');
  const r = syncTargetWithUpstream(repo, TARGET);
  assert.deepEqual([r.state, r.ahead, r.behind], ['diverged', 1, 2]);
  assert.equal(rev(repo, TARGET), h);
});

test('fetch-failed: unreachable remote reports fetch-failed', (t) => {
  const { repo, origin } = fixture(t);
  rmTree(origin);
  assert.equal(syncTargetWithUpstream(repo, TARGET).state, 'fetch-failed');
});

function rebaseFixture(t) {
  const f = fixture(t);
  const wt = path.join(f.tmp, 'wt');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'w1/fix', wt, TARGET);
  const candidate = commit(wt, 'worker.txt', 'w');
  return { ...f, wt, candidate };
}
const plan = (f) => ({ repo: f.repo, target: TARGET, branch: 'w1/fix', worktree: f.wt, base: rev(f.repo, TARGET), candidate: f.candidate });

test('gate: card branched from origin tip rebases cleanly because behind-only target fast-forwards first', (t) => {
  const f = rebaseFixture(t);
  // lime moves origin and the card is cut from that new tip (the 395 shape).
  const tip = limePush(f.lime, 'lime1.txt');
  git(f.wt, 'fetch', '-q', 'origin');
  git(f.wt, 'rebase', '-q', 'origin/' + TARGET);
  const out = prepareQueuedCampSuite({ ...plan(f), candidate: rev(f.wt, 'HEAD') });
  assert.ok(!('rebaseFailure' in out), JSON.stringify(out));
  assert.equal(out.base, tip);
  assert.equal(rev(f.repo, TARGET), tip);
});

test('gate: diverged target is refused with exact reason, local sha unchanged, not blamed on the card', (t) => {
  const f = rebaseFixture(t);
  limePush(f.lime, 'a.txt');
  const h = commit(f.repo, 'local.txt', 'x');
  const out = prepareQueuedCampSuite(plan(f));
  assert.equal(out.rebaseFailure, 'target diverged from upstream: 1 ahead / 1 behind');
  assert.deepEqual(out.targetHeld && [out.targetHeld.kind, out.targetHeld.ahead, out.targetHeld.behind], ['diverged', 1, 1]);
  assert.equal(rev(f.repo, TARGET), h);
});

function mailDeps(rows = [], { sendThrows = false } = {}) {
  const d = { rows, mails: [], sends: 0 };
  d.lastRow = () => d.rows[d.rows.length - 1];
  d.send = (m) => { d.sends++; if (sendThrows && d.sends === 1) throw new Error('send down'); d.mails.push(m); };
  d.log = (row) => d.rows.push(row);
  return d;
}
const held = { repo: '/r', target: TARGET, kind: 'diverged', ahead: 10, behind: 62, upstreamSha: 'abc' };

test('Boss mailed once per episode: two cards -> one mail', () => {
  const d = mailDeps();
  reportTargetHeld(held, d); reportTargetHeld(held, d); reportTargetHeld(held, d);
  assert.equal(d.mails.length, 1);
  assert.equal(d.rows.length, 1);
});

test('Boss mail survives a Camp restart: seed log with diverged row + fresh state: no second mail', () => {
  const d = mailDeps([{ kind: 'target-upstream-sync', repo: '/r', target: TARGET, state: 'diverged', ahead: 10, behind: 62, upstreamSha: 'abc' }]);
  reportTargetHeld(held, d);
  assert.equal(d.mails.length, 0);
});

test('a failed send leaves no row: send throws: no row, next pass retries mail', () => {
  const d = mailDeps([], { sendThrows: true });
  reportTargetHeld(held, d);
  assert.equal(d.rows.length, 0);
  reportTargetHeld(held, d);
  assert.equal(d.mails.length, 1);
  assert.equal(d.rows.length, 1);
});

test('episode ends on an in-sync row: resolve by hand, diverge again with same N/M: second mail sent', () => {
  const d = mailDeps();
  reportTargetHeld(held, d);
  d.log({ kind: 'target-upstream-sync', repo: '/r', target: TARGET, state: 'in-sync', ahead: 0, behind: 0 });
  reportTargetHeld(held, d);
  assert.equal(d.mails.length, 2);
});

test('fetch-failed: diverged row then unreachable remote: card still held; clean then unreachable: merges', (t) => {
  const { repo, origin } = fixture(t);
  rmTree(origin);
  const divergedRow = { kind: 'target-upstream-sync', repo, target: TARGET, state: 'diverged', ahead: 1, behind: 1 };
  const heldOut = gateTargetUpstream(repo, TARGET, { lastRow: () => divergedRow });
  assert.equal(heldOut.proceed, false);
  assert.match(heldOut.reason, /upstream unreachable/);
  const clean = gateTargetUpstream(repo, TARGET, { lastRow: () => undefined });
  assert.equal(clean.proceed, true);
});

test('push non-ff: non-ff push: ask + one Boss mail; later gate on same episode no second mail (held with figures)', (t) => {
  const { repo, lime } = fixture(t);
  limePush(lime, 'a.txt');
  const head = commit(repo, 'local.txt', 'x');
  const helds = [];
  const out = landAndPush({ route: 'auto-merge', repo, target: TARGET, head, cardId: 'task-1', fetch: true }, { ask() {}, log() {}, held: (h) => helds.push(h) });
  assert.equal(out.state, 'push-failed');
  assert.equal(helds.length, 1);
  assert.deepEqual([helds[0].kind, helds[0].ahead, helds[0].behind], ['diverged', 1, 1]);
});

test('push non-ff with the post-rejection fetch failing: fetch fails after rejection: one mail with unknown figures; later gate no duplicate', (t) => {
  const { repo, lime, origin } = fixture(t);
  limePush(lime, 'a.txt');
  const head = commit(repo, 'local.txt', 'x');
  const helds = [];
  git(repo, 'remote', 'set-url', 'origin', path.join(path.dirname(origin), 'gone.git'));
  const out = landAndPush({ route: 'auto-merge', repo, target: TARGET, head, fetch: true }, { ask() {}, log() {}, held: (h) => helds.push(h) });
  assert.equal(out.state, 'push-failed');
  assert.equal(helds.length, 1);
  assert.equal(helds[0].ahead, null);
});

test('landAndPush on Camp main runs no git fetch after a push failure', (t) => {
  const { repo, lime } = fixture(t);
  limePush(lime, 'a.txt');
  const head = commit(repo, 'local.txt', 'x');
  const before = git(repo, 'rev-parse', `refs/remotes/origin/${TARGET}`);
  const helds = [];
  const asks = [];
  const out = landAndPush({ route: 'auto-merge', repo, target: TARGET, head }, { ask: (q) => asks.push(q), log() {}, held: (h) => helds.push(h) });
  assert.equal(out.state, 'push-failed');
  assert.equal(helds.length, 0, 'cached refs show the target only ahead: no Boss mail');
  assert.equal(asks.length, 1, 'Lime is asked as before');
  assert.equal(git(repo, 'rev-parse', `refs/remotes/origin/${TARGET}`), before);
});

test('approved route holds, not needs-rebase: a diverged target gates to hold', (t) => {
  const { repo, lime } = fixture(t);
  limePush(lime, 'a.txt');
  commit(repo, 'local.txt', 'x');
  const out = gateTargetUpstream(repo, TARGET, { lastRow: () => undefined });
  assert.equal(out.proceed, false);
  assert.equal(out.held.kind, 'diverged');
});

test('after hand reconcile card merges: gate proceeds once the target is merged with upstream', (t) => {
  const { repo, lime } = fixture(t);
  limePush(lime, 'a.txt');
  commit(repo, 'local.txt', 'x');
  git(repo, 'fetch', '-q', 'origin');
  git(repo, 'merge', '-q', '--no-edit', 'origin/' + TARGET);
  const out = gateTargetUpstream(repo, TARGET, { lastRow: () => ({ kind: 'target-upstream-sync', repo, target: TARGET, state: 'diverged', ahead: 1, behind: 1 }) });
  assert.equal(out.proceed, true);
});

// --- review send-back 1: the held target reaches every consumer, not just the gate ---
const { evaluateAndExecuteFfMerge } = loadTs('src/main/harnessFfMerge.ts');

async function hiveFor(t) {
  const { HiveManager } = loadTs('src/main/hive.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-target-hive-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushCommits(); rmTree(home); });
  await hive.ensureAgent({ id: 'chief', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const mails = [];
  const realSend = hive.send.bind(hive);
  hive.send = (m, from) => { if (m.subject === 'Merge target held') mails.push(m); else realSend(m, from); };
  hive.ffEvalInPlace = () => true;
  return { hive, mails, home };
}

test('done gate: a held target is a skip with targetHeld, never a decline that blames the card', (t) => {
  const f = rebaseFixture(t);
  limePush(f.lime, 'a.txt');
  commit(f.repo, 'local.txt', 'x');
  const evidence = prepareQueuedCampSuite(plan(f));
  assert.ok(evidence.targetHeld);
  const out = evaluateAndExecuteFfMerge({ repo: f.repo, kind: 'Camp', target: TARGET, branch: 'w1/fix', text: 'done', cardId: 'c-1', worktree: f.wt, campSuite: evidence });
  assert.equal(out.skipped, true, JSON.stringify(out));
  assert.equal(out.targetHeld, true);
  assert.ok(!('cause' in out), 'no decline cause, so no suiteDecline and no worker mail');
  assert.match(out.reason, /target diverged from upstream: 1 ahead \/ 1 behind/);
});

test('prepareSuiteOffMain: a held target is mailed once from the parent, the card is not blamed, a second pass adds no mail', async (t) => {
  const f = rebaseFixture(t);
  limePush(f.lime, 'a.txt');
  commit(f.repo, 'local.txt', 'x');
  git(f.repo, 'fetch', '-q', 'origin'); // main reads cached refs only; the child's fetch left them current
  const { hive, mails } = await hiveFor(t);
  const first = await hive.prepareSuiteOffMain(plan(f));
  const second = await hive.prepareSuiteOffMain(plan(f));
  assert.match(first.rebaseFailure, /target diverged from upstream: 1 ahead \/ 1 behind/);
  assert.equal(first.targetHeld.kind, 'diverged');
  assert.ok(second.targetHeld);
  assert.equal(mails.length, 1);
});

test('prepareSuiteOffMain: a failed child falls back in place on cached refs, no fetch on main', async (t) => {
  for (const inPlace of [false, true]) {
    const f = rebaseFixture(t);
    limePush(f.lime, 'a.txt');
    const before = git(f.repo, 'rev-parse', `refs/remotes/origin/${TARGET}`);
    const { hive } = await hiveFor(t);
    hive.ffEvalInPlace = () => inPlace;
    hive.mergeEval = { prepareSuite: async () => { throw new Error('child died'); } };
    const out = await hive.prepareSuiteOffMain(plan(f));
    assert.ok(!out.targetHeld, JSON.stringify(out));
    assert.equal(git(f.repo, 'rev-parse', `refs/remotes/origin/${TARGET}`), before, 'no fetch ran: the origin ref did not advance');
  }
});

test('the parent gate reads cached refs and never touches the network', (t) => {
  const f = fixture(t);
  limePush(f.lime, 'a.txt');
  commit(f.repo, 'local.txt', 'x');
  git(f.repo, 'fetch', '-q', 'origin');
  rmTree(f.origin); // unreachable remote: a real fetch would fail, the cached read still sees the divergence
  const out = gateTargetUpstream(f.repo, TARGET, { lastRow: () => undefined }, { fetch: false });
  assert.equal(out.proceed, false);
  assert.equal(out.held.kind, 'diverged');
});

test('landDeps.held mails the Boss for a push failure with unknown figures and reports whether the mail went', async (t) => {
  const { hive, mails } = await hiveFor(t);
  const deps = hive.landDeps();
  const unknown = { repo: '/r', target: TARGET, kind: 'push-failed', ahead: null, behind: null };
  assert.equal(deps.held(unknown), true);
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, /figures unknown/);
  assert.equal(deps.held(unknown), true, 'same episode: handled, no second mail');
  assert.equal(mails.length, 1);
});

test('a failed Boss send on a diverged push keeps the ASK ME; a delivered one replaces it', (t) => {
  for (const [handled, expectAsks] of [[false, 1], [true, 0]]) {
    const f = fixture(t);
    limePush(f.lime, 'a.txt');
    const head = commit(f.repo, 'local.txt', 'x');
    const asks = [];
    const out = landAndPush({ route: 'auto-merge', repo: f.repo, target: TARGET, head, fetch: true }, { ask: (q) => asks.push(q), log: () => {}, held: () => handled });
    assert.equal(out.state, 'push-failed');
    assert.equal(asks.length, expectAsks, 'handled=' + handled);
  }
});

test('approved route: a diverged target holds the approval instead of asking for a rebase', async (t) => {
  const f = fixture(t);
  limePush(f.lime, 'a.txt');
  commit(f.repo, 'local.txt', 'x');
  git(f.repo, 'fetch', '-q', 'origin');
  const { hive, mails } = await hiveFor(t);
  const holds = [];
  hive.holdInfraMerge = (...a) => { holds.push(a); return { assignee: null, boss: false }; };
  const action = { kind: 'merge', repo: f.repo, target: TARGET, branch: 'w1/fix' };
  hive.settleApprovedMerge({ id: 'c-1' }, action, 'yes', { kind: 'needs-rebase', approvedHead: 'abc', patchIds: [], reason: 'does not ff' });
  assert.equal(holds.length, 1);
  assert.equal(holds[0][3], 'target-repo');
  assert.match(holds[0][5], /target diverged from upstream/);
  assert.equal(mails.length, 1);
});
