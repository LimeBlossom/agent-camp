'use strict';

require('../test-support/fixture-identity.cjs');

// Card 636: a done held for a missing piece outlives a job result that moves its card to todo, a real send-back still
// drops it, and a worker whose held done is given up on an open card is told once. Seeded from task-20261222091108-636:
// held for symptomCheck, a Unity result moved the card to todo, the hold was dropped 0.2s later with no word to anyone.

const { handledDones } = require('../test-support/done-mail.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { finishCard } = loadTs('src/main/workerTools.ts');

const T_SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'no change in wakes' };
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...a], { encoding: 'utf8' }).trim();

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-held-636-'));
  t.after(() => rmTree(root));
  const dir = path.join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
  const parent = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'w1/fix-1');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'b\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'fix');
  return { dir, parent, head: git(dir, 'rev-parse', 'HEAD') };
}

const check = (r, over = {}) => ({
  command: 'mgba-timer2 fish.lua', parentSha: r.parent, branchSha: r.head,
  parentOutput: 'frame 12 stutter freeze 60 frames', branchOutput: 'frame 12 smooth fixed no freeze', branchExit: 0,
  symptom: 'stutter', fixed: 'smooth', ...over
});

async function floor(t, card) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-held-636-home-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: home });
  fs.writeFileSync(path.join(home, 'hive', 'projects.json'), JSON.stringify([{ name: 'CSD', repo: null }, { name: 'PokeCamp', repo: null }]));
  hive.writeTasks([{ title: 'T', assignee: 'w1', status: 'doing', dependsOn: [], createdAt: '2026-12-22T00:00:00Z', brief: 'did it', notes: '', ...card }]);
  const id = card.id;
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  const heldFile = path.join(home, 'hive', 'held-dones.json');
  const f = {
    hive,
    home,
    card: () => hive.cardRecord(id),
    set: (over) => hive.writeTasks([{ ...hive.cardRecord(id), ...over }]),
    done: (n = 'a-done.json') => fs.writeFileSync(path.join(outbox, n), JSON.stringify({ act: 'done', to: 'boss', subject: `${id} done`, body: `Implemented ${id}` })),
    patch: (body, n = 'b-patch.json') => fs.writeFileSync(path.join(outbox, n), JSON.stringify({ to: 'harness', act: 'task-patch', body: { id, ...body } })),
    pass: async () => { hive.routeOnce(); await hive.routeSettled(); },
    jobResult: (agentId = 'w1') => hive.recordJobResult({ agentId, cardId: id, move: true,
      entry: { id: 'r1', kind: 'unity', ok: true, summary: 'Unity run passed', logPath: null, resultPath: '/x/r1/result.json', durationSec: 1, at: '2026-12-22T15:00:00Z' } }),
    rework: () => hive.applyTaskMessage('god-1', 'task-patch', { id, rework: { fixes: 'Fix the jaw roots.', escalate: false } }),
    held: () => (fs.existsSync(heldFile) ? JSON.parse(fs.readFileSync(heldFile, 'utf8'))[id] : undefined),
    logged: (kind) => hive.logTail(2000).filter((e) => e.kind === kind && e.id === id),
    dropMail: () => hive.inbox('w1').filter((m) => /^Held done dropped/.test(m.subject)),
    bossDones: () => handledDones(hive).filter((m) => m.from === 'w1')
  };
  return f;
}

const fixFloor = (t, r, over = {}) => floor(t, { id: 'fix-1', title: 'Fish stutter', project: 'CSD', kind: 'code', tests: false, bugFix: true,
  testsReady: { branch: 'w1/fix-1', worktree: r.dir, head: r.head, then: 'implement', uncovered: [] }, ...over });
const tokensFloor = (t) => floor(t, { id: 'camp-1', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }] });

test('a held done survives its own job result moving the card to todo, and a valid check replays it', async (t) => {
  const r = repo(t); const f = await fixFloor(t, r);
  f.done(); await f.pass();
  assert.equal(f.held().piece, 'symptomCheck');
  assert.equal(f.jobResult(), 'moved');
  assert.equal(f.card().status, 'todo', 'the result still moves the card');
  await f.pass(); await f.pass();
  assert.ok(f.held(), 'the hold stands while the card is in todo');
  f.patch({ symptomCheck: check(r) }); await f.pass(); await f.pass();
  assert.equal(f.logged('held-done-piece-replayed').length, 1);
  assert.equal(f.logged('held-done-piece-dropped').length, 0);
  assert.equal(f.bossDones().length, 1);
  assert.equal(f.hive.inbox('w1').length, 1, 'only the first ask for the check was mailed');
});

test('a done held on a card already in todo is not dropped on the next pass', async (t) => {
  const r = repo(t); const f = await fixFloor(t, r, { status: 'todo' });
  f.done(); await f.pass(); await f.pass();
  assert.equal(f.held()?.piece, 'symptomCheck');
  assert.equal(f.dropMail().length, 0);
});

test('a done held on a card its worker parked stands', async (t) => {
  const r = repo(t); const f = await fixFloor(t, r);
  f.done(); await f.pass();
  f.set({ status: 'todo', workerWait: { kind: 'restart', why: 'needs the new build', at: '2026-12-22T00:00:00Z' } });
  await f.pass(); await f.pass();
  assert.equal(f.held()?.piece, 'symptomCheck');
});

for (const after of ['doing', 'a job result']) {
  test(`a rework of a card in ${after} drops the hold and tells the worker once`, async (t) => {
    const r = repo(t); const f = await fixFloor(t, r);
    f.done(); await f.pass();
    if (after !== 'doing') { f.jobResult(); await f.pass(); assert.ok(f.held(), 'the job result alone keeps the hold'); }
    assert.equal(f.rework().ok, true);
    await f.pass(); await f.pass();
    assert.equal(f.held(), undefined);
    assert.equal(f.logged('held-done-piece-dropped').length, 1);
    assert.equal(f.dropMail().length, 1);
    assert.match(f.dropMail()[0].body, /send your done again/i);
    f.patch({ symptomCheck: check(r) }); await f.pass(); await f.pass();
    assert.equal(f.bossDones().length, 0, 'the sent-back done never replays');
  });
}

test('a hold that ends because the card closed mails nobody; one on a card set to merge:false tells the worker', async (t) => {
  const closed = await fixFloor(t, repo(t));
  closed.done(); await closed.pass();
  closed.set({ status: 'done' }); await closed.pass();
  assert.equal(closed.held(), undefined);
  assert.equal(closed.dropMail().length, 0);
  const open = await fixFloor(t, repo(t));
  open.done(); await open.pass();
  open.set({ merge: false }); await open.pass(); await open.pass();
  assert.equal(open.held(), undefined);
  assert.equal(open.dropMail().length, 1);
});

test('a job result that lands between a rework and the next pass does not revive the dropped hold', async (t) => {
  const r = repo(t); const f = await fixFloor(t, r);
  f.done(); await f.pass();
  assert.equal(f.held().piece, 'symptomCheck');
  assert.equal(f.rework().ok, true);
  assert.equal(f.card().status, 'todo');
  assert.equal(f.jobResult(), 'moved');
  await f.pass();
  assert.equal(f.held(), undefined, 'the send-back still drops the hold');
  assert.equal(f.dropMail().length, 1);
});

test('a tokens hold survives the job result and replays', async (t) => {
  const f = await tokensFloor(t);
  f.done(); await f.pass();
  assert.equal(f.held().piece, 'tokens');
  assert.equal(f.jobResult(), 'moved');
  await f.pass();
  f.patch({ tokens: T_SAME }); await f.pass();
  assert.equal(f.logged('held-done-piece-replayed').length, 1);
  assert.equal(f.dropMail().length, 0);
});

test('a held done whose file cannot be put back tells the worker once', async (t) => {
  const f = await tokensFloor(t);
  f.done(); await f.pass();
  fs.rmSync(f.held().archived);
  f.patch({ tokens: T_SAME }); await f.pass(); await f.pass();
  assert.equal(f.logged('held-done-replay-failed').length, 1);
  assert.equal(f.dropMail().length, 1);
});

test('the worker named in the hold sends the held piece, and only that, on an unassigned card', async (t) => {
  const r = repo(t); const f = await fixFloor(t, r);
  f.done(); await f.pass();
  f.jobResult();
  f.set({ assignee: '' });
  await f.pass();
  assert.ok(f.held(), 'losing the assignee is not a send-back');
  assert.equal(f.card().releasedBy, 'w1', 'the replayed done must bind to this card');
  const ask = (who, body) => f.hive.previewTaskMessage(who, 'task-patch', { id: 'fix-1', ...body });
  assert.match(ask('w1', { symptomCheck: check(r), notesAppend: 'x' }).reason, /not assigned to you/);
  assert.match(ask('w2', { symptomCheck: check(r) }).reason, /not assigned to you/);
  f.patch({ symptomCheck: check(r) }); await f.pass(); await f.pass();
  assert.equal(f.card().symptomCheck?.branchSha, r.head, 'the patch was applied');
  assert.equal(f.logged('held-done-piece-replayed').length, 1);
  assert.equal(f.held(), undefined);
});

test('the worker named in the hold may not patch a card someone else holds', async (t) => {
  const r = repo(t); const f = await fixFloor(t, r);
  f.done(); await f.pass();
  f.set({ assignee: 'w2' });
  assert.match(f.hive.previewTaskMessage('w1', 'task-patch', { id: 'fix-1', symptomCheck: check(r) }).reason, /not assigned to you/);
});

for (const piece of ['symptomCheck', 'tokens']) {
  test(`a ${piece} hold leaves the card to another worker that restart-parked it, whose job result still lands`, async (t) => {
    const f = piece === 'tokens' ? await tokensFloor(t) : await fixFloor(t, repo(t));
    f.done(); await f.pass();
    assert.equal(f.held().piece, piece);
    f.set({ assignee: 'w2' });
    f.set({ workerWait: { kind: 'restart', why: 'its own Unity run', at: '2026-12-22T00:00:00Z' } });
    assert.ok(!f.card().assignee, 'the park released the card');
    assert.equal(f.card().releasedBy, 'w2');
    await f.pass(); await f.pass();
    assert.equal(f.card().releasedBy, 'w2', 'the hold does not take the card from the worker that parked it');
    assert.equal(f.held()?.piece, piece);
    assert.equal(f.logged('held-done-piece-replayed').length, 0, 'the done cannot bind to this card, so it is not judged as landed');
    assert.equal(f.jobResult('w2'), 'moved');
  });
}

test('a tokens hold on an unassigned card waits for the tokens', async (t) => {
  const f = await tokensFloor(t);
  f.done(); await f.pass();
  f.set({ assignee: '' }); await f.pass(); await f.pass();
  assert.equal(f.logged('held-done-piece-replayed').length, 0, 'nothing landed yet');
  assert.equal(f.held()?.piece, 'tokens');
  f.patch({ tokens: T_SAME }); await f.pass();
  assert.equal(f.logged('held-done-piece-replayed').length, 1);
});

test('a valid check replays the done when passes come faster than the git reads', async (t) => {
  // Spins to the next millisecond, so two passes never share a start time.
  const tick = () => { const at = Date.now(); while (Date.now() === at) { /* spin */ } };
  const r = repo(t); const f = await fixFloor(t, r, { symptomCheck: check(r, { branchSha: r.parent }) });
  f.done(); await f.pass();
  assert.equal(f.held().piece, 'symptomCheck');
  tick();
  f.patch({ symptomCheck: check(r) });
  // Each second pass starts while the first one's reads still run: their answers are unchanged, so they start no pass.
  for (let i = 0; i < 4; i++) {
    f.hive.routeOnce(); tick();
    f.hive.routeOnce();
    await Promise.all(f.hive.gitReads.inFlight());
    tick();
  }
  assert.equal(f.logged('held-done-piece-replayed').length, 1);
});

/** The real finish_card for `agentId`, with the router passing while it waits on the harness. */
async function finish(f, r, agentId, over = {}) {
  const hiveRoot = path.join(f.home, 'hive');
  const timer = setInterval(() => f.hive.routeOnce(), 10);
  try {
    return await finishCard({ cardId: 'tr-1', brief: 'b', summary: 's', uncovered: [], ...over },
      { hiveRoot, agentId, cwd: r.dir }, { timeoutMs: 5000, pollMs: 5, graceMs: 200 });
  } finally { clearInterval(timer); await f.hive.routeSettled(); }
}

test('a testsReady hold on an unassigned card is supplied by its worker through finish_card, and nothing else goes through', async (t) => {
  const r = repo(t);
  git(r.dir, 'checkout', '-qb', 'w1/tr-1');
  const f = await floor(t, { id: 'tr-1', project: 'CSD', kind: 'code', branch: 'w1/tr-1' });
  f.done(); await f.pass();
  assert.equal(f.held().piece, 'testsReady');
  f.set({ assignee: '' }); await f.pass();

  assert.equal((await finish(f, r, 'w2')).isError, true, 'another agent is refused');
  assert.equal((await finish(f, r, 'w1', { tokens: T_SAME })).isError, true, 'a second field is refused');
  assert.equal(f.card().testsReady, undefined);

  const res = await finish(f, r, 'w1');
  assert.equal(res.isError, undefined, res.content[0].text);
  await f.pass(); await f.pass();
  assert.equal(f.card().testsReady.head, r.head);
  assert.equal(f.card().brief, 'did it', 'only testsReady was written');
  assert.equal(f.card().result, undefined);
  assert.equal(f.logged('held-done-superseded').length, 0, 'no second done was queued');
  assert.equal(f.logged('held-done-piece-replayed').length, 1);
  assert.equal(f.logged('done-refused-tests-ready').length, 1, 'the replayed done is not refused again');
});

for (const [name, park] of [
  ['by the harness', (f) => assert.deepEqual(f.hive.parkAgentCards('w1', 'wrap-up'), ['fix-1'])],
  ['as blocked', (f) => f.set({ status: 'blocked', parkedFrom: 'doing', parkedAt: new Date().toISOString() })]
]) {
  test(`a held done survives a closing-time park ${name} and the unpark back to todo`, async (t) => {
    const r = repo(t); const f = await fixFloor(t, r);
    f.done(); await f.pass();
    park(f); await f.pass();
    assert.deepEqual(f.hive.unparkClosingTimeCards(), ['fix-1']);
    assert.equal(f.card().status, 'todo');
    await f.pass(); await f.pass();
    assert.equal(f.held()?.piece, 'symptomCheck');
    assert.equal(f.dropMail().length, 0);
    f.patch({ symptomCheck: check(r) }); await f.pass(); await f.pass();
    assert.equal(f.logged('held-done-piece-replayed').length, 1);
  });
}

test('a card reworked and then parked before the next pass does not revive the hold at unpark', async (t) => {
  const r = repo(t); const f = await fixFloor(t, r);
  f.done(); await f.pass();
  assert.equal(f.rework().ok, true);
  f.set({ status: 'blocked', parkedFrom: 'todo', parkedAt: new Date().toISOString() });
  assert.deepEqual(f.hive.unparkClosingTimeCards(), ['fix-1']);
  await f.pass();
  assert.equal(f.held(), undefined, 'the send-back still drops the hold');
});
