'use strict';

// Card 2284: the Camp restart watchdog runs in its own process with no hive handle. Its outcome
// (rollback, rollback failed, startup unconfirmed, restart or maintenance failure) is dropped as a
// file under <hive>/camp-failures/, and the running Camp turns each drop into a pool card through
// the same filer as build and restart failures (card 2233). The Boss is mailed only when a step refuses.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const OLD_SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);
const GOD = 'chief';

function hiveRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-rollback-card-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ godId: GOD, agents: { [GOD]: { id: GOD, isGod: true } } }));
  fs.mkdirSync(path.join(root, 'agents', GOD, 'inbox'), { recursive: true });
  return root;
}

const bossInbox = (root) => fs.readdirSync(path.join(root, 'agents', GOD, 'inbox')).filter((f) => f.endsWith('.json'));
const logRows = (root) => {
  const file = path.join(root, 'log.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
};
const dropDir = (root) => path.join(root, 'camp-failures');
const drops = (root) => fs.existsSync(dropDir(root)) ? fs.readdirSync(dropDir(root)).filter((f) => f.endsWith('.json')).sort() : [];

/** A watchdog run whose replacement never proves its startup, so it rolls back. */
function rollbackOptions(root, overrides = {}) {
  const { deliverWatchdogOutcome } = loadTs('src/main/campFailureDrop.ts');
  let now = 0;
  return {
    token: 'restart-test-token',
    execPath: '/fixture/current.AppImage',
    rollbackPath: `/fixture/builds/PokeCamp-${OLD_SHA}.AppImage`,
    expectedSha: NEW_SHA,
    timeoutMs: 20,
    waitForOldExit: async () => {},
    launch: async () => {},
    stopReplacement: async () => {},
    verifyRollback: async () => true,
    readStartupEvents: () => [],
    now: () => now,
    wait: async () => { now += 10; },
    fileFailure: (subject, body) => deliverWatchdogOutcome(root, subject, body),
    ...overrides
  };
}

/** The main-process side: the 2233 filer with a recording hive. */
function filer({ accept = true } = {}) {
  const { createCampFailureFiler } = loadTs('src/main/stallLadder.ts');
  const cards = [];
  const mails = [];
  const file = createCampFailureFiler({
    addTask: (card) => { cards.push(card); return accept; },
    mailBoss: (subject, body) => mails.push({ subject, body }),
    priority: 'high',
    now: () => 1_765_000_000_000
  });
  return { file, cards, mails };
}

const OUTCOMES = [
  { name: 'rolled back', subject: /Camp restart rolled back/, overrides: {} },
  { name: 'rollback startup unconfirmed', subject: /Camp rollback startup unconfirmed/, overrides: { verifyRollback: async () => false } },
  {
    name: 'rollback failed',
    subject: /Camp rollback failed/,
    overrides: { launch: async (p) => { if (p.includes('builds')) throw new Error('rollback fixture failure'); } }
  },
  {
    name: 'old Camp never exited',
    subject: /Camp restart did not complete/,
    overrides: { waitForOldExit: async () => { throw new Error('The previous Camp process did not exit.'); } }
  }
];

for (const outcome of OUTCOMES) {
  test(`a simulated watchdog outcome (${outcome.name}) becomes a pool card, not a Boss mail`, async (t) => {
    const { runCampRestartWatchdog } = loadTs('src/main/campRestart.ts');
    const { drainCampFailures } = loadTs('src/main/campFailureDrop.ts');
    const root = hiveRoot(t);

    await runCampRestartWatchdog(rollbackOptions(root, outcome.overrides));

    assert.deepEqual(bossInbox(root), [], 'the watchdog no longer writes into the Boss inbox');
    assert.equal(logRows(root).filter((row) => row.kind === 'message').length, 0, 'no mail row is logged');
    assert.ok(logRows(root).some((row) => row.kind === 'camp-restart-watchdog' && outcome.subject.test(row.subject)),
      'the outcome is still recorded in log.jsonl');
    assert.equal(drops(root).length, 1, 'one drop file waits for the running Camp');

    const { file, cards, mails } = filer();
    assert.equal(drainCampFailures(root, file), 1);
    assert.equal(cards.length, 1, 'the drop becomes one card-create payload');
    assert.match(cards[0].title, outcome.subject);
    assert.match(cards[0].description, /did not (start|exit)|previous Camp/);
    assert.equal(cards[0].assignment, 'pool');
    assert.equal(cards[0].status, 'todo');
    assert.deepEqual(mails, [], 'an accepted card sends no Boss mail');
    assert.deepEqual(drops(root), [], 'a filed drop is cleared');
    assert.equal(drainCampFailures(root, file), 0, 'and is never filed twice');
    assert.equal(cards.length, 1);
  });
}

test('the rollback card names the build that failed and the image Camp rolled back to', async (t) => {
  const { runCampRestartWatchdog } = loadTs('src/main/campRestart.ts');
  const { drainCampFailures } = loadTs('src/main/campFailureDrop.ts');
  const root = hiveRoot(t);
  await runCampRestartWatchdog(rollbackOptions(root));
  const { file, cards } = filer();
  drainCampFailures(root, file);
  assert.match(cards[0].description, new RegExp(NEW_SHA.slice(0, 8)));
  assert.match(cards[0].description, new RegExp(`PokeCamp-${OLD_SHA}\\.AppImage`));
});

test('several outcomes of one restart are filed in the order they happened', async (t) => {
  const { runCampRestartWatchdog } = loadTs('src/main/campRestart.ts');
  const { drainCampFailures } = loadTs('src/main/campFailureDrop.ts');
  const root = hiveRoot(t);
  await runCampRestartWatchdog(rollbackOptions(root, {
    beforeLaunch: async () => { throw new Error('maintenance fixture failure'); }
  }));
  assert.equal(drops(root).length, 2);
  const { file, cards, mails } = filer();
  assert.equal(drainCampFailures(root, file), 2);
  assert.deepEqual(cards.map((c) => c.title), ['Weekly CLI maintenance did not complete', 'Camp restart rolled back']);
  assert.deepEqual(mails, []);
});

test('the watchdog mails the Boss only when its drop is refused, through the router with a lane', async (t) => {
  const { runCampRestartWatchdog } = loadTs('src/main/campRestart.ts');
  const root = hiveRoot(t);
  fs.writeFileSync(dropDir(root), 'not a folder'); // the drop cannot be written

  await runCampRestartWatchdog(rollbackOptions(root));

  assert.deepEqual(bossInbox(root), [], 'nothing is written straight into the Boss inbox');
  const outbox = path.join(root, 'agents', 'harness', 'outbox');
  const files = fs.readdirSync(outbox).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1, 'the fallback is one routed mail');
  const mail = JSON.parse(fs.readFileSync(path.join(outbox, files[0]), 'utf8'));
  assert.equal(mail.to, 'boss');
  assert.equal(mail.bossKind, 'camp-failure');
  assert.match(mail.subject, /Camp restart rolled back/);
});

test('the fallback mail reaches Pichu when seated and Pikachu otherwise', async (t) => {
  const { HiveManager } = loadTs('src/main/hive.ts');
  const { deliverWatchdogOutcome } = loadTs('src/main/campFailureDrop.ts');
  for (const seat of [true, false]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-failure-lane-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const hive = new HiveManager(() => home);
    hive.standingDispatcher = seat;
    await hive.ensureAgent({ id: 'god-1', name: 'Pikachu', provider: 'claude', cwd: home, isGod: true });
    fs.writeFileSync(path.join(hive.root(), 'camp-failures'), 'not a folder');
    deliverWatchdogOutcome(hive.root(), 'Camp restart rolled back', 'body');
    await hive.routeOnce();
    const pichu = hive.dispatcherId();
    const to = seat ? pichu : 'god-1';
    assert.equal(hive.inbox(to).filter((m) => m.subject === 'Camp restart rolled back').length, 1, 'seat=' + seat);
    if (seat) assert.equal(hive.inbox('god-1').length, 0);
  }
});

test('campFailureDrop writes no Boss inbox itself', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'campFailureDrop.ts'), 'utf8');
  assert.doesNotMatch(src, /'inbox'/);
});

test('a refused card falls back to Boss mail once and the drop is not refiled', async (t) => {
  const { runCampRestartWatchdog } = loadTs('src/main/campRestart.ts');
  const { drainCampFailures } = loadTs('src/main/campFailureDrop.ts');
  const root = hiveRoot(t);
  await runCampRestartWatchdog(rollbackOptions(root));
  const { file, cards, mails } = filer({ accept: false });
  assert.equal(drainCampFailures(root, file), 1);
  assert.equal(cards.length, 1);
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /Camp restart rolled back/);
  assert.equal(drainCampFailures(root, file), 0);
  assert.equal(mails.length, 1);
});

test('the drain ignores a missing folder and a drop still being written', (t) => {
  const { drainCampFailures } = loadTs('src/main/campFailureDrop.ts');
  const root = hiveRoot(t);
  const { file, cards } = filer();
  assert.equal(drainCampFailures(root, file), 0, 'no folder yet');
  fs.mkdirSync(dropDir(root));
  fs.writeFileSync(path.join(dropDir(root), 'half-written.json.tmp'), '{"subject":');
  assert.equal(drainCampFailures(root, file), 0);
  assert.deepEqual(cards, []);
  assert.ok(fs.existsSync(path.join(dropDir(root), 'half-written.json.tmp')), 'an in-flight write is left alone');
});

test('an unreadable drop is filed once with its raw text instead of being lost or refiled', (t) => {
  const { drainCampFailures } = loadTs('src/main/campFailureDrop.ts');
  const root = hiveRoot(t);
  fs.mkdirSync(dropDir(root));
  fs.writeFileSync(path.join(dropDir(root), '0001-garbled.json'), 'not json at all');
  const { file, cards } = filer();
  assert.doesNotThrow(() => drainCampFailures(root, file));
  assert.equal(cards.length, 1);
  assert.match(cards[0].description, /not json at all/);
  assert.equal(drainCampFailures(root, file), 0);
  assert.equal(cards.length, 1);
});

test('wiring: the watchdog process files through the drop and Camp drains it into the 2233 filer', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  const watchdog = read('src/main/campRestartWatchdog.ts');
  assert.match(watchdog, /from '\.\/campFailureDrop'/);
  assert.match(watchdog, /fileFailure:\s*\(subject, body\)\s*=>\s*deliverWatchdogOutcome\(root, subject, body\)/);
  assert.doesNotMatch(watchdog, /'inbox'/, 'the watchdog process writes no inbox itself');
  const index = indexSource();
  assert.match(index, /drainCampFailures\([\s\S]{0,80}fileCampFailureCard/, 'Camp drains drops into the pool-card filer');
});
