'use strict';

// Card 4830: Camp main sat near 100% CPU re-checking held dones. Every outbox pass ran each held done through the done
// gates, and each gate re-read config (getHome), re-read registry.json and re-scanned the whole ledger. One pass over
// 30 held dones on a 600-card board must cost what a pass over one held done costs: one config read, one registry
// read and one card index per pass, not one per done per check.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { AsyncGitReads } = loadTs('src/main/asyncGitReads.ts');

const CARDS = 600;
const WORKERS = 10;
const HELD = 30;
const BOSS = 'god-1';

const workerId = (i) => `w${i}`;
const cardId = (i) => `card-${String(i).padStart(4, '0')}`;

/** A board of CARDS code cards spread over WORKERS workers. Without a worktree no card has a testsReady, so a done on any
 *  open one is held for it; with one every card has a testsReady there, so a done waits in the outbox on its git reads. */
function board(worktree) {
  const tasks = [];
  for (let i = 0; i < CARDS; i++) {
    const w = workerId(i % WORKERS);
    tasks.push({
      id: cardId(i),
      title: `Card ${i}`,
      assignee: w,
      status: i % 3 === 0 ? 'doing' : i % 3 === 1 ? 'todo' : 'done',
      project: 'PokeCamp',
      kind: 'code',
      brief: `Branch ${w}/${cardId(i)} for this card.`,
      createdAt: '2026-12-01T10:00:00.000Z',
      ...(worktree ? { testsReady: { branch: `${w}/${cardId(i)}`, worktree, head: 'abc1234', then: 'implement', uncovered: [], declaredAt: '2026-12-01T11:00:00.000Z' } } : {})
    });
  }
  return tasks;
}

/** The first n open cards, one done each, written to their workers' outboxes. */
function writeDones(home, n) {
  const open = board().filter((t) => t.status === 'doing' || t.status === 'todo').slice(0, n);
  for (const card of open) {
    const out = path.join(home, 'hive', 'agents', card.assignee, 'outbox');
    fs.mkdirSync(out, { recursive: true });
    const done = { act: 'done', to: BOSS, cardId: card.id, subject: `${card.id} done`, body: `branch ${card.assignee}/${card.id} @ abc1234` };
    fs.writeFileSync(path.join(out, `${card.id}-done.json`), JSON.stringify(done));
  }
  return open.map((c) => c.id);
}

const SCANS = ['some', 'every', 'find', 'findIndex', 'filter', 'map', 'forEach', 'reduce', 'flatMap'];

/** Counts, while fn runs: getHome calls (each one a readConfig in the app), reads of registry.json and tasks.json,
 *  and full-ledger scans (an array method called on an array at least CARDS long). */
function counted(getHomeCalls, fn) {
  const counts = { config: 0, registryReads: 0, tasksReads: 0, ledgerScans: 0 };
  const startConfig = getHomeCalls.n;
  const realRead = fs.readFileSync;
  const realArray = {};
  fs.readFileSync = function (p, ...rest) {
    const name = typeof p === 'string' ? path.basename(p) : '';
    if (name === 'registry.json') counts.registryReads++;
    if (name === 'tasks.json') counts.tasksReads++;
    return realRead.call(this, p, ...rest);
  };
  for (const m of SCANS) {
    realArray[m] = Array.prototype[m];
    Array.prototype[m] = function (...args) {
      if (this.length >= CARDS) counts.ledgerScans++;
      return realArray[m].apply(this, args);
    };
  }
  try {
    fn();
  } finally {
    fs.readFileSync = realRead;
    for (const m of SCANS) Array.prototype[m] = realArray[m];
  }
  counts.config = getHomeCalls.n - startConfig;
  return counts;
}

/** A floor with the board and n dones, after the pass that first sees them; returns the counts for the next pass.
 *  mode 'piece': each done is held for its card's testsReady. mode 'outbox': git reads never settle, so each done stays
 *  in its outbox and every pass runs it through the done gates again (the 12-11 profile). */
async function measure(t, n, mode) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-held-done-cost-'));
  t.after(() => rmTree(home));
  const getHomeCalls = { n: 0 };
  const hive = new HiveManager(() => { getHomeCalls.n++; return home; });
  await hive.ensureAgent({ id: BOSS, name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  for (let i = 0; i < WORKERS; i++) await hive.ensureAgent({ id: workerId(i), name: `Worker${i}`, provider: 'claude', cwd: home });
  if (mode === 'outbox') hive.gitReads = new AsyncGitReads(() => {}, () => new Promise(() => {}));
  hive.writeTasks(board(mode === 'outbox' ? home : undefined));
  const ids = writeDones(home, n);
  hive.routeOnce(); // the pass that first sees the dones; the counted pass is the steady state after it
  const pass = counted(getHomeCalls, () => hive.routeOnce());
  const held = hive.logTail(10000).filter((e) => e.kind === 'done-refused-tests-ready').map((e) => e.id);
  const waiting = ids.filter((id) => fs.existsSync(path.join(home, 'hive', 'agents', workerOf(id), 'outbox', `${id}-done.json`)));
  return { ids, held, waiting, pass };
}

const workerOf = (id) => workerId(Number(id.slice('card-'.length)) % WORKERS);

function assertFlat(one, many) {
  assert.equal(many.config, one.config, 'config is read once per pass, not once per done per check');
  assert.equal(many.registryReads, one.registryReads, 'registry.json is read once per pass, not once per done per check');
  assert.equal(many.tasksReads, one.tasksReads, 'tasks.json is read once per pass');
  assert.equal(many.ledgerScans, one.ledgerScans, 'the ledger is indexed once per pass, not scanned once per done per check');
}

test('re-checking 30 dones held for testsReady on a 600-card board reads config, registry and ledger no more often than one', async (t) => {
  const one = await measure(t, 1, 'piece');
  const many = await measure(t, HELD, 'piece');
  assert.equal(many.ids.length, HELD, 'the board has HELD open cards to hold dones on');
  assert.deepEqual([...many.held].sort(), [...many.ids].sort(), 'every done is held for its testsReady (behaviour unchanged)');
  t.diagnostic(`one held done: ${JSON.stringify(one.pass)}; ${HELD} held dones: ${JSON.stringify(many.pass)}`);
  assertFlat(one.pass, many.pass);
});

test('a pass over 30 dones waiting in the outbox on git reads, on a 600-card board, costs what a pass over one costs', async (t) => {
  const one = await measure(t, 1, 'outbox');
  const many = await measure(t, HELD, 'outbox');
  assert.deepEqual(many.waiting, many.ids, 'every done is still in its outbox, waiting on its git reads (behaviour unchanged)');
  assert.deepEqual(many.held, [], 'none is held for a piece: each has its testsReady');
  t.diagnostic(`one waiting done: ${JSON.stringify(one.pass)}; ${HELD} waiting dones: ${JSON.stringify(many.pass)}`);
  assertFlat(one.pass, many.pass);
});
