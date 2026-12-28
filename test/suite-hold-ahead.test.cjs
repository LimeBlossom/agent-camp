'use strict';

// A gate run is not spent on a done the router would then hold: the queue asks before the run, for every done joining a
// batch, and again after the gate's own rebase. A done given back is held by the router, which tells its worker at once.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { HiveManager, git, pending, until, manualTimers, cardOf, floor, batchOfThree } = require('../test-support/batch-verdict-landing-931-fixture.cjs');

const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { patchIds } = loadTs('src/main/approvedMerge.ts');
const { gateRound } = loadTs('src/main/taskPatchShared.ts');
const { ART_WORK_KINDS } = loadTs('src/shared/workKind.ts');

const check = (parentSha, branchSha) => ({
  command: 'replay fish.lua', parentSha, branchSha, parentOutput: 'frame 12 stutter', branchOutput: 'frame 12 smooth', branchExit: 0,
  symptom: 'stutter', fixed: 'smooth'
});

/** Makes the branch's card a fix card whose symptom check ran at `branchSha`. */
const fixCard = (f, b, branchSha, extra = {}) => f.patchCard(cardOf(b), {
  ...extra,
  kind: 'code', bugFix: true, symptomCheck: check(f.tip('master'), branchSha), testsReady: { branch: b, worktree: f.repo, then: 'implement', uncovered: [] }
});
/** The first gate result, whichever done it is for: a done that should have been held fails the asserts, not the clock. */
const firstResult = (f) => until(() => Object.keys(f.results).length > 0);
const heldAhead = (f) => f.kinds('suite-held-ahead').map((e) => `${e.branch}:${e.stage}`);

test('a stale check at the front of the queue is found before the run, and the next done runs without it', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  fixCard(f, 'w/a', f.tip('master'));
  for (const b of ['w/a', 'w/b']) f.queue(b, { gt: true });
  await firstResult(f);
  assert.deepEqual(heldAhead(f), ['w/a:before-run']);
  assert.deepEqual(f.gates, [['w-b.txt']]);
  assert.equal(f.results['w/a'], undefined, 'no verdict for the held done');
});

test('a done with a stale check joins no batch, and the others land on one run', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c']);
  fixCard(f, 'w/b', f.tip('master'));
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b, { gt: true });
  await until(() => f.results['w/a']);
  assert.deepEqual(heldAhead(f), ['w/b:batch']);
  assert.deepEqual(f.gates, [['w-a.txt', 'w-c.txt']]);
  f.merge('w/a');
  await until(() => f.results['w/c']);
  assert.equal(f.gates.length, 1, 'w/c keeps the verdict of the batch it was tested in');
  assert.equal(f.started('w/b'), 0);
});

test("a check the gate's own rebase made stale is found before the gate runs", async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.commitOn('w/a', 'fix.txt');
  const checked = f.tip('w/a');
  fixCard(f, 'w/a', checked, { project: 'GravityTactics' });
  // The branch's first commit is on master already, so the rebase drops it: the branch no longer carries the patches the check ran on.
  f.commitOn('master', 'moved.txt');
  git(f.repo, 'cherry-pick', 'w/a~1');
  for (const b of ['w/a', 'w/b']) f.queue(b, { gt: true });
  await firstResult(f);
  assert.notEqual(f.tip('w/a'), checked, 'the gate rebased the branch');
  assert.deepEqual(heldAhead(f), ['w/a:after-rebase']);
  assert.match(f.kinds('suite-held-ahead')[0].reason, /stale/);
  assert.doesNotMatch(f.kinds('suite-held-ahead')[0].reason, /could not be read/);
  assert.deepEqual(f.gates, [['moved.txt', 'w-a.txt', 'w-b.txt']]);
});

test("a check carried across the gate's same-patch rebase runs its gate", async (t) => {
  const f = floor(t, ['w/a']);
  const checked = f.tip('w/a');
  fixCard(f, 'w/a', checked, { project: 'GravityTactics' });
  f.commitOn('master', 'moved.txt');
  f.queue('w/a', { gt: true });
  await until(() => f.results['w/a']);
  assert.notEqual(f.tip('w/a'), checked, 'the gate rebased the branch');
  assert.deepEqual(heldAhead(f), []);
  assert.deepEqual(f.gates, [['moved.txt', 'w-a.txt']]);
});

test('a done whose card was sent back while it was queued joins no batch', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c']);
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b, { gt: true });
  f.hive.campSuiteJobs.find((j) => j.branch === 'w/b').agentId = 'w1';
  f.patchCard(cardOf('w/b'), { reworkUnread: { for: 'w1', by: 'god' } });
  await until(() => f.results['w/a']);
  assert.deepEqual(heldAhead(f), ['w/b:batch']);
  assert.match(f.kinds('suite-held-ahead')[0].reason, /sent it back/);
  assert.deepEqual(f.gates, [['w-a.txt', 'w-c.txt']]);
});

test("a visual PASS the gate's own rebase left behind is found before the gate runs, and the merge path holds that done", async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  const assets = () => fs.mkdirSync(path.join(f.repo, 'Assets'), { recursive: true });
  assets();
  f.commitOn('w/a', 'Assets/Torch.prefab');
  const judged = f.tip('w/a');
  const imagePath = path.join(f.home, 'still.png');
  fs.writeFileSync(imagePath, 'still');
  f.patchCard(cardOf('w/a'), { kind: 'code', visualVerdict: {
    verdict: 'PASS', by: 'snivy', head: judged, imagePath, imageSha256: crypto.createHash('sha256').update('still').digest('hex'),
    at: '2026-12-23T12:00:00Z', question: 'Does the torch read?', depicts: 'none: a tint change'
  } });
  // Master changed the same asset's import settings, so the PASS does not carry to the rebased head.
  assets();
  f.commitOn('master', 'Assets/Torch.prefab.meta');
  for (const b of ['w/a', 'w/b']) f.queue(b, { gt: true });
  await firstResult(f);
  assert.notEqual(f.tip('w/a'), judged, 'the gate rebased the branch');
  assert.deepEqual(heldAhead(f), ['w/a:after-rebase']);
  assert.deepEqual(f.gates, [['Assets', 'w-b.txt']]);
  // The done given back carries no suite evidence: the merge path must hold it before it asks for a suite.
  const card = { ...f.cards().find((c) => c.id === cardOf('w/a')), project: 'GravityTactics' };
  const out = handleHarnessFfMerge('w1', { act: 'done', subject: `${card.id} done`, body: 'Implemented', cardId: card.id }, [card], { repos: { GT: f.repo }, bases: { GT: 'master' } });
  assert.equal(out.visualVerdictMissing, true, JSON.stringify(out));
});

test('a done with a question to Lime opened while it was queued joins no batch', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c']);
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b, { gt: true });
  f.patchCard(cardOf('w/b'), { humanQA: [{ q: 'Is this the right fish?' }] });
  await until(() => f.results['w/a']);
  assert.deepEqual(heldAhead(f), ['w/b:batch']);
  assert.deepEqual(f.gates, [['w-a.txt', 'w-c.txt']]);
});

test("a done whose approval hold Lime's recorded approval covers runs its gate, rebased or not", async (t) => {
  const f = floor(t, ['w/a']);
  f.patchCard(cardOf('w/a'), {
    approvalRequired: true, approvalHeldAt: '2026-12-20T00:00:00Z',
    limeApproval: { head: f.tip('w/a'), patchIds: patchIds(f.repo, `master..${f.tip('w/a')}`), answeredAt: '2026-12-21T00:00:00Z', repo: f.repo, target: 'master', branch: 'w/a' }
  });
  f.commitOn('master', 'moved.txt');
  f.queue('w/a', { gt: true });
  await until(() => f.results['w/a']);
  assert.deepEqual(heldAhead(f), []);
  assert.deepEqual(f.gates, [['moved.txt', 'w-a.txt']]);
});

const tokens = (net) => ({ net, adds: 'a wake', removes: 'none', payer: 'worker', reason: 'measured' });
/** Every hold of the router that needs only the card and its branch head, as a change that arrives while the done is queued. */
const routerHolds = {
  'a pending review gate': { patch: (f, b) => ({ pendingGate: { round: gateRound(f.cards().find((c) => c.id === cardOf(b))) } }), reason: /pending review gate/ },
  'an art kind with no review': { patch: () => ({ kind: ART_WORK_KINDS[0] }), reason: /art kind/ },
  'a net higher cost': { patch: () => ({ project: 'PokeCamp', tokens: tokens('higher') }), reason: /approval pending/ },
  'no typed tokens': { patch: () => ({ project: 'PokeCamp' }), reason: /typed tokens field/ },
  'a head the harness cannot price': { patch: () => ({ project: 'PokeCamp', tokens: { ...tokens('same'), reason: 'derived by the harness from the merge diff' } }), commit: 'src/main/wake.ts', reason: /approval pending/ },
  'a local-only agent': { patch: () => ({ assignee: 'local1' }), reason: /approval pending/ },
  'a tests-first head': { patch: (f, b) => ({ testsReady: { branch: b, head: f.tip(b), worktree: f.repo, then: 'review', uncovered: [] } }), reason: /tests-first handoff/ }
};
for (const [name, hold] of Object.entries(routerHolds)) {
  test(`a done held by the router for ${name} joins no batch, and the one behind it keeps its pass`, async (t) => {
    const f = floor(t, ['w/a', 'w/b', 'w/c']);
    f.hive.setFfMergeDeps({ repos: { Camp: f.repo, GT: f.repo }, bases: { Camp: 'master', GT: 'master' }, localOnlyAgents: ['local1'] });
    if (hold.commit) {
      fs.mkdirSync(path.join(f.repo, path.dirname(hold.commit)), { recursive: true });
      f.commitOn('w/b', hold.commit);
    }
    for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b, { gt: true });
    f.patchCard(cardOf('w/b'), hold.patch(f, 'w/b'));
    await until(() => f.results['w/a']);
    assert.deepEqual(heldAhead(f), ['w/b:batch']);
    assert.match(f.kinds('suite-held-ahead')[0].reason, hold.reason);
    f.merge('w/a');
    await until(() => f.results['w/c']);
    assert.deepEqual(f.gates, [['w-a.txt', 'w-c.txt']]);
  });
}

/** Queues a, b and c, with w/b an accepted done as the harness replays it: reviewed at its tip, in the review-accepted file. */
function acceptedInBatch(f, reviewed = {}) {
  const card = cardOf('w/b');
  const deps = { repos: { Camp: f.repo, GT: f.repo }, bases: { Camp: 'master', GT: 'master' } };
  f.hive.setFfMergeDeps(deps);
  f.patchCard(card, { project: 'GravityTactics', reviewPassed: { head: f.tip('w/b'), branch: 'w/b', target: 'master', repo: f.repo, ...reviewed } });
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b, { gt: true, ...(b === 'w/b' ? { replay: true, full: path.join(f.home, 'hive', 'outbox', `review-accepted-${card}.json`) } : {}) });
  return deps;
}
const amend = (f, b, message) => { git(f.repo, 'checkout', '-q', b); git(f.repo, 'commit', '-q', '--amend', '-m', message); git(f.repo, 'checkout', '-q', 'master'); };

/** The done's result, or any hold: a done wrongly held fails the asserts instead of leaving the test waiting. */
const judged = (f, b) => until(() => f.results[b] || f.kinds('suite-held-ahead').length > 0);

const refusedReplays = {
  'its branch moved since review': { after: (f) => f.commitOn('w/b', 'late.txt'), reason: /w\/b moved since review/ },
  'its branch is gone since review': { after: (f) => git(f.repo, 'branch', '-D', 'w/b'), reason: /w\/b is gone since review/ },
  'projects.json changed since review': { reviewed: { target: 'main' }, reason: /changed since review/ }
};
for (const [name, c] of Object.entries(refusedReplays)) {
  test(`an accepted done the router refuses because ${name} joins no batch, and the one behind it keeps its pass`, async (t) => {
    const f = floor(t, ['w/a', 'w/b', 'w/c']);
    const deps = acceptedInBatch(f, c.reviewed);
    c.after?.(f);
    await until(() => f.results['w/a']);
    assert.deepEqual(heldAhead(f), ['w/b:batch']);
    assert.match(f.kinds('suite-held-ahead')[0].reason, c.reason);
    f.merge('w/a');
    await until(() => f.results['w/c']);
    assert.deepEqual(f.gates, [['w-a.txt', 'w-c.txt']]);
    // The router says the same of the done given back to it.
    const card = f.cards().find((x) => x.id === cardOf('w/b'));
    const out = handleHarnessFfMerge('w1', { act: 'done', subject: '', body: '', cardId: card.id, replay: true }, [card], deps);
    assert.equal(out.kind, 'refused', JSON.stringify(out));
    assert.equal(out.reason, f.kinds('suite-held-ahead')[0].reason);
  });
}

test('an accepted done whose head stands joins the batch', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c']);
  acceptedInBatch(f);
  await judged(f, 'w/a');
  assert.deepEqual(heldAhead(f), []);
  assert.deepEqual(f.gates, [['w-a.txt', 'w-b.txt', 'w-c.txt']]);
});

test("an accepted done carried across the gate's same-patch rebase runs its gate", async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c']);
  const reviewed = f.tip('w/b');
  acceptedInBatch(f);
  f.commitOn('master', 'moved.txt');
  await judged(f, 'w/a');
  assert.deepEqual(heldAhead(f), []);
  f.merge('w/a');
  await judged(f, 'w/b');
  assert.deepEqual(heldAhead(f), []);
  assert.notEqual(f.results['w/b'].candidate, reviewed, 'the gate rebased the branch');
});

test('a head with an AI co-author trailer joins no batch', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c']);
  f.hive.setFfMergeDeps({ repos: { Camp: f.repo, GT: f.repo }, bases: { Camp: 'master', GT: 'master' } });
  f.patchCard(cardOf('w/b'), { project: 'GravityTactics' });
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b, { gt: true });
  amend(f, 'w/b', 'w/b\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
  await until(() => f.results['w/a']);
  assert.deepEqual(heldAhead(f), ['w/b:batch']);
  assert.match(f.kinds('suite-held-ahead')[0].reason, /co-author trailer/);
  assert.deepEqual(f.gates, [['w-a.txt', 'w-c.txt']]);
});

test("a refusal that can clear during the run does not keep a done out, and a done file's own replay mark does not count", async (t) => {
  const f = floor(t, ['w/a']);
  const card = cardOf('w/a');
  f.hive.setFfMergeDeps({ repos: { Camp: f.repo, GT: f.repo }, bases: { Camp: 'master', GT: 'master' } });
  // An ordinary done from before the review: only a review-accepted file is a replay.
  f.patchCard(card, { project: 'GravityTactics', reviewPassed: { head: f.tip('w/a'), branch: 'w/a', target: 'main', repo: f.repo } });
  const full = f.queue('w/a', { gt: true });
  fs.writeFileSync(full, JSON.stringify({ replay: true }));
  // The target checked out in a linked worktree refuses a merge only until that tree lets go of it.
  git(f.repo, 'checkout', '-q', '--detach');
  git(f.repo, 'worktree', 'add', '-q', path.join(f.home, 'holds-master'), 'master');
  await judged(f, 'w/a');
  assert.deepEqual(heldAhead(f), []);
  assert.equal(f.gates.length, 1);
});

test('a done given back once and not held by the router runs its gate instead of looping', async (t) => {
  const f = floor(t, ['w/a']);
  fixCard(f, 'w/a', f.tip('master'));
  const full = f.queue('w/a', { gt: true });
  f.hive.suiteHeldReleases.set(full, Date.now());
  await until(() => f.results['w/a']);
  assert.deepEqual(heldAhead(f), []);
  assert.equal(f.gates.length, 1);
});

test('when the first done of a passed batch is held, the others share one new run and none lands on the old pass', async (t) => {
  const f = await batchOfThree(t);
  assert.deepEqual(f.gates, [['w-a.txt', 'w-b.txt', 'w-c.txt']]);
  // The hold archives the done, which ends its landing wait.
  fs.renameSync(f.fulls['w/a'], `${f.fulls['w/a']}.held`);
  f.sweep();
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed(), ['w/b:head-not-merged']);
  assert.deepEqual(f.gates.slice(1), [['w-b.txt', 'w-c.txt']]);
  f.merge('w/b');
  await until(() => f.results['w/c']);
  assert.equal(f.gates.length, 2, 'w/c lands on the run that tested its exact tree');
});

/** A routed worker done on a fix card, as the router leaves it while its suite job waits. */
async function routed(t, staleCheck) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hold-ahead-'));
  t.after(() => rmTree(home));
  const repo = path.join(home, 'repo');
  git(home, 'init', '-q', '-b', 'master', repo);
  const commit = (name) => { fs.writeFileSync(path.join(repo, name), `${name}\n`); git(repo, 'add', '.'); git(repo, 'commit', '-qm', name); return git(repo, 'rev-parse', 'HEAD'); };
  const base = commit('base.txt');
  git(repo, 'checkout', '-q', '-b', 'w1/fix-1');
  const head = commit('fix.txt');
  const hive = new HiveManager(() => home);
  hive.landingTimers = manualTimers();
  hive.setFfMergeDeps({ repos: { GT: repo } });
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  fs.writeFileSync(path.join(home, 'hive', 'projects.json'), JSON.stringify([{ name: 'CSD', repo: null }]));
  hive.writeTasks([{ id: 'fix-1', title: 'Fish stutter', assignee: 'w1', status: 'doing', project: 'CSD', kind: 'code', tests: false, bugFix: true,
    dependsOn: [], createdAt: '2026-12-15T00:00:00Z', brief: 'did it', notes: '', symptomCheck: check(base, staleCheck ? base : head),
    testsReady: { branch: 'w1/fix-1', worktree: repo, head, then: 'implement', uncovered: [] } }]);
  const full = path.join(home, 'hive', 'agents', 'w1', 'outbox', 'a-done.json');
  fs.writeFileSync(full, JSON.stringify({ act: 'done', to: 'boss', subject: 'fix-1 done', body: 'Implemented fix-1' }));
  const logs = [];
  const log = hive.appendLog.bind(hive);
  hive.appendLog = (e) => { logs.push(e); return log(e); };
  const heldFile = path.join(home, 'hive', 'held-dones.json');
  const held = () => (fs.existsSync(heldFile) ? JSON.parse(fs.readFileSync(heldFile, 'utf8'))['fix-1'] : undefined);
  return { hive, repo, base, head, full, logs, held };
}

test('the worker of a done held before the run is told then, with no gate run', async (t) => {
  const f = await routed(t, true);
  let gates = 0;
  f.hive.gtSuiteRunner = async () => { gates++; return { ok: true, line: 'wwr green' }; };
  f.hive.campSuiteOutbox.set(f.full, null);
  // The done was written long before the gate gave it back: only the release makes an earlier head read too old.
  const written = new Date(Date.now() - 3_600_000);
  fs.utimesSync(f.full, written, written);
  let released;
  const release = f.hive.suiteHeldReleases.set.bind(f.hive.suiteHeldReleases);
  f.hive.suiteHeldReleases.set = (full, at) => { released = at; return release(full, at); };
  const readsSince = [];
  const pends = f.hive.gitPends.bind(f.hive);
  f.hive.gitPends = (notBefore, ...rest) => { readsSince.push(notBefore); return pends(notBefore, ...rest); };
  f.hive.queueCampSuite({ repo: f.repo, target: 'master', branch: 'w1/fix-1', worktree: '.', base: f.base, candidate: f.head, kind: 'GT' },
    () => true, () => undefined, undefined, { agentId: 'w1', cardId: 'fix-1', full: f.full });
  await f.hive.gtSuiteLane;
  await f.hive.routeSettled();
  assert.equal(gates, 0);
  assert.equal(f.held()?.piece, 'symptomCheck', 'the router holds the done');
  assert.ok(readsSince.includes(released), 'a head read from before the gate gave the done back is not trusted');
  const mail = f.hive.inbox('w1');
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /the check is stale/);
  assert.equal(f.hive.suiteHeldReleases.size, 0, 'the hold ends the release, so the replayed done is checked again');
});

test('a head read still pending after a pass is waited for: the pass and the lane are kept, and the done routes on the answer', async (t) => {
  const f = await routed(t, false);
  let gates = 0;
  f.hive.gtSuiteRunner = async () => { gates++; return { ok: true, line: 'wwr green' }; };
  const evidence = { repo: f.repo, base: f.base, candidate: f.head, result: { ok: true, line: 'wwr green' } };
  f.hive.campSuiteOutbox.set(f.full, evidence);
  const landing = f.hive.suiteLandingWait(f.full, { gtLane: true, repo: f.repo, target: 'master', branch: 'w1/fix-1', cardId: 'fix-1', evidence });
  f.hive.gitPends = () => true;
  await f.hive.routeSettled();
  assert.equal(await pending(landing), 'pending', 'the lane still waits for this landing');
  assert.equal(f.hive.campSuiteOutbox.get(f.full), evidence, 'the pass is kept');
  assert.equal(f.hive.inbox('w1').length, 0, 'a pending read is not a hold the worker hears about');
  assert.ok(!f.logs.some((e) => e.kind === 'suite-queue-state-dropped'));
  delete f.hive.gitPends;
  for (let i = 0; i < 4 && f.held(); i++) await f.hive.routeSettled();
  assert.equal(f.held(), undefined, 'the answer released the done');
  assert.equal(f.hive.cardRecord('fix-1').symptomCheckVerified.head, f.head);
  assert.equal(f.hive.inbox('w1').length, 0);
  assert.equal(gates, 0, 'no second run');
});
