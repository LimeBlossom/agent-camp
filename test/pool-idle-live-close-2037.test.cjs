'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planPoolClaim, PoolStallWatch, settlePoolPass } = loadTs('src/main/poolAssignment.ts');
const { TodoNudger } = loadTs('src/main/todoNudge.ts');

const NOW = '2026-12-06T04:30:00Z';

function poolCard(id, extra = {}) {
  return {
    id,
    title: id,
    status: 'todo',
    dependsOn: [],
    priority: 'high',
    createdAt: NOW,
    project: 'PokeCamp',
    assignment: 'pool',
    kind: 'code',
    ...extra
  };
}

function fakeClock() {
  let next = 1;
  const timers = new Map();
  return {
    scheduler: {
      set: (fn, ms) => {
        const id = next++;
        timers.set(id, { fn, ms });
        return id;
      },
      clear: (id) => timers.delete(id)
    },
    flush: () => {
      for (const [id, entry] of [...timers.entries()]) {
        timers.delete(id);
        entry.fn();
      }
    }
  };
}

test('(a) idle live worker with no open card claims a todo pool card while busy live worker is skipped', () => {
  const card = poolCard('task-pool-2037');
  const busyLive = {
    id: 'ada',
    dormant: false,
    restorable: true,
    live: true,
    idle: false,
    role: 'Developer',
    kinds: ['code'],
    projects: ['PokeCamp']
  };
  assert.equal(planPoolClaim([card], { workers: [busyLive] }), null);

  const idleLive = { ...busyLive, id: 'bulba', idle: true };
  const match = planPoolClaim([card], { workers: [busyLive, idleLive] });
  assert.deepEqual(
    match ? { cardId: match.cardId, assignee: match.assignee } : null,
    { cardId: 'task-pool-2037', assignee: 'bulba' }
  );

  // Behaviour of the post-claim path: a claim promotes the worker and fires the tasks-changed callback.
  const claimCalls = { promoted: [], notes: 0, logs: [] };
  const settled = settlePoolPass({
    cards: [card],
    state: { workers: [busyLive, idleLive] },
    proposal: { card, cardId: card.id, assignee: 'bulba' },
    queuedCount: 1,
    now: Date.parse(NOW),
    watch: new PoolStallWatch(),
    claim: () => true,
    promoteIdle: (assignee) => claimCalls.promoted.push(assignee),
    log: (entry) => claimCalls.logs.push(entry),
    warn: () => {},
    noteTasksChanged: () => { claimCalls.notes += 1; }
  });
  assert.equal(settled, true);
  assert.deepEqual(claimCalls.promoted, ['bulba']);
  assert.equal(claimCalls.notes, 1, 'a pool claim must trigger noteTasksChanged');
  assert.deepEqual(claimCalls.logs.map((l) => [l.kind, l.card, l.agentId]), [['pool-claimed', 'task-pool-2037', 'bulba']]);

  // A refused claim must not announce a board change.
  let refusedNotes = 0;
  const refused = settlePoolPass({
    cards: [card],
    state: { workers: [busyLive, idleLive] },
    proposal: { card, cardId: card.id, assignee: 'bulba' },
    queuedCount: 1,
    now: Date.parse(NOW),
    watch: new PoolStallWatch(),
    claim: () => false,
    promoteIdle: () => {},
    log: () => {},
    warn: () => {},
    noteTasksChanged: () => { refusedNotes += 1; }
  });
  assert.equal(refused, false);
  assert.equal(refusedNotes, 0);
});

test('(b) queued-message close refusal is re-proposed after queue delivery clears', () => {
  const clock = fakeClock();
  const closes = [];
  const state = {
    eligible: true,
    hasMail: false,
    canClose: true,
    memoryUpdated: true,
    ledger: [
      { id: 'c1', title: 'c1', status: 'blocked', assignee: 'bulba', review: { by: 'camp-route', cause: 'done-auto-block', requestedAt: new Date().toISOString() }, notes: 'awaiting boss merge', brief: 'branch abc' }
    ]
  };
  const nudger = new TodoNudger({
    scheduler: clock.scheduler,
    delayMs: 0,
    retryMs: 60_000,
    facts: (id) => ({
      eligible: state.eligible,
      hasMail: state.hasMail,
      canClose: state.canClose,
      cards: [],
      finishedCards: state.ledger.filter((c) => c.assignee === id),
      memoryUpdated: state.memoryUpdated
    }),
    nudge: () => true,
    ignored: () => {},
    close: (_id, cards) => { closes.push(cards.map((c) => c.id)); return true; }
  });

  nudger.begin('bulba', ['c1'], ['c1']);
  nudger.noteDone('bulba');
  nudger.noteHook('bulba', 'Stop');
  clock.flush();
  assert.equal(closes.length, 1);

  assert.equal(nudger.closeRefused('bulba', 'queued-message'), true);
  assert.equal(nudger.closeStands('bulba'), false);

  // Repeated queued-message refusals must not exhaust close retries, and queueCleared must re-propose immediately.
  assert.equal(typeof nudger.queueCleared, 'function', 'TodoNudger must expose queueCleared');
  nudger.queueCleared('bulba');
  assert.equal(closes.length, 2, 'queueCleared while idle must re-propose close immediately');

  // Verify renderer -> main wiring exists for queueCleared.
  const useHiveSrc = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/hooks/useHive.ts'), 'utf8');
  assert.match(useHiveSrc, /hiveQueueCleared/);
});

test('(c) case-4: done for an already-done card still closes the session', () => {
  const clock = fakeClock();
  const closes = [];
  const state = {
    eligible: true,
    hasMail: false,
    canClose: true,
    memoryUpdated: true,
    ledger: [
      // Card was already marked done by Boss/merge without a brief, and session started without it in worked.
      { id: 'c-done', title: 'c-done', status: 'done', assignee: 'bulba', notes: 'merged' }
    ]
  };
  const nudger = new TodoNudger({
    scheduler: clock.scheduler,
    delayMs: 0,
    retryMs: 60_000,
    facts: (id) => ({
      eligible: state.eligible,
      hasMail: state.hasMail,
      canClose: state.canClose,
      cards: [],
      finishedCards: state.ledger.filter((c) => c.assignee === id),
      memoryUpdated: state.memoryUpdated
    }),
    nudge: () => true,
    ignored: () => {},
    close: (_id, cards) => { closes.push(cards.map((c) => c.id)); return true; }
  });

  nudger.begin('bulba', []);
  nudger.noteHook('bulba', 'Stop');
  clock.flush();
  assert.equal(closes.length, 0);

  nudger.noteDone('bulba');
  clock.flush();
  assert.deepEqual(closes, [[]], 'done for an already-done card must propose last-card close');
});

test('(d) case-5: done held in campSuiteOutbox counts as reported immediately (noteDone + card-close) and logs suite-queued with queue position', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'case5-suite-hold-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  const wt1 = path.join(root, 'wt-grookey');
  const wt2 = path.join(root, 'wt-chimchar');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');

  git(repo, 'worktree', 'add', '-q', '-b', 'grookey/c-1998', wt1, 'lime/local');
  fs.writeFileSync(path.join(wt1, 'g.txt'), 'g\n');
  git(wt1, 'add', 'g.txt');
  git(wt1, 'commit', '-qm', 'grookey fix');
  const tip1 = git(wt1, 'rev-parse', 'HEAD');

  git(repo, 'worktree', 'add', '-q', '-b', 'chimchar/c-1999', wt2, 'lime/local');
  fs.writeFileSync(path.join(wt2, 'c.txt'), 'c\n');
  git(wt2, 'add', 'c.txt');
  git(wt2, 'commit', '-qm', 'chimchar fix');
  const tip2 = git(wt2, 'rev-parse', 'HEAD');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'grookey', name: 'Grookey', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'chimchar', name: 'Chimchar', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });

  const tokens = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'test' };
  const brief1 = `Branch grookey/c-1998 @ ${tip1} (worktree ${wt1}), base lime/local ${base}.`;
  const brief2 = `Branch chimchar/c-1999 @ ${tip2} (worktree ${wt2}), base lime/local ${base}.`;
  hive.writeTasks([
    {
      id: 'c-1998', title: 'G', assignee: 'grookey', status: 'blocked', project: 'PokeCamp', tokens, dependsOn: [], createdAt: NOW, brief: brief1, review: { by: 'camp-route', cause: 'done-auto-block', requestedAt: new Date().toISOString() }, notes: 'awaiting boss merge',
      testsReady: { branch: 'grookey/c-1998', worktree: wt1, head: base, uncovered: [], then: 'implement' }
    },
    {
      id: 'c-1999', title: 'C', assignee: 'chimchar', status: 'blocked', project: 'PokeCamp', tokens, dependsOn: [], createdAt: NOW, brief: brief2, review: { by: 'camp-route', cause: 'done-auto-block', requestedAt: new Date().toISOString() }, notes: 'awaiting boss merge',
      testsReady: { branch: 'chimchar/c-1999', worktree: wt2, head: base, uncovered: [], then: 'implement' }
    }
  ]);

  const clock = fakeClock();
  const closes = [];
  const nudger = new TodoNudger({
    scheduler: clock.scheduler,
    delayMs: 0,
    retryMs: 60_000,
    facts: (id) => ({
      eligible: true,
      hasMail: false,
      canClose: true,
      cards: [],
      finishedCards: hive.tasks().tasks.filter((c) => (c.assignee || c.handedOff?.by) === id),
      memoryUpdated: true
    }),
    nudge: () => true,
    ignored: () => {},
    close: (id, cards) => { closes.push({ id, cards: cards.map((c) => c.id) }); return true; }
  });

  assert.equal(typeof hive.setDoneReportedObserver, 'function', 'HiveManager must expose setDoneReportedObserver');
  hive.setDoneReportedObserver((agentId) => nudger.noteDone(agentId));
  hive.setRoutedObserver((msg, _targets, meta) => {
    if (msg.from && msg.act === 'done' && !meta?.doneAlreadyReported) nudger.noteDone(msg.from);
  });

  nudger.begin('grookey', ['c-1998'], ['c-1998']);
  nudger.noteHook('grookey', 'Stop');
  clock.flush();
  assert.equal(closes.length, 0, 'not closed before done is reported');

  // Block the serial suite queue before routing Grookey and Chimchar dones.
  let releaseQueue;
  hive.campSuiteQueue = new Promise((r) => { releaseQueue = r; });

  const grookeyDone = path.join(home, 'hive', 'agents', 'grookey', 'outbox', 'done-1998.json');
  const chimcharDone = path.join(home, 'hive', 'agents', 'chimchar', 'outbox', 'done-1999.json');
  fs.writeFileSync(grookeyDone, JSON.stringify({ to: 'boss', act: 'done', subject: 'c-1998 done', body: brief1, tokens }));
  fs.writeFileSync(chimcharDone, JSON.stringify({ to: 'boss', act: 'done', subject: 'c-1999 done', body: brief2, tokens }));

  t.after(() => {
    fs.rmSync(grookeyDone, { force: true });
    fs.rmSync(chimcharDone, { force: true });
    releaseQueue?.();
  });

  await hive.routeSettled();
  clock.flush();

  // Both done files remain in outbox held by campSuiteOutbox, yet noteDone + card-close fired immediately.
  assert.equal(fs.existsSync(grookeyDone), true, 'grookey done still held in outbox waiting for suite');
  assert.deepEqual(closes, [{ id: 'grookey', cards: [] }], 'grookey must close immediately when accepted into suite hold');

  // Verify suite-queued log events with increasing queue positions.
  await hive.appends?.flush?.();
  const logPath = path.join(home, 'hive', 'log.jsonl');
  const rows = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const queuedRows = rows.filter((r) => r.kind === 'suite-queued');
  assert.equal(queuedRows.length, 2, 'must log suite-queued for both queued dones');
  assert.equal(queuedRows[0].position, 1);
  assert.equal(queuedRows[1].position, 2);

  // Verify src/main/index.ts wires setDoneReportedObserver and guards routedObserver against double noteDone.
  const indexSrc = indexSource();
  assert.match(indexSrc, /setDoneReportedObserver/);
});
