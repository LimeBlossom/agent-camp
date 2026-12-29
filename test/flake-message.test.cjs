'use strict';

// A flake the gate excused keeps its failure message: on the suite-flake row and on the deflake card.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { runCampMergeSuite, clearBaselineRuns } = loadTs('src/main/campMergeSuite.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const FILE = 'test/dormant-wake.test.cjs';
const TITLE = `Deflake ${FILE}`;

test('a red-then-green gate run hands the failure message to onSuiteFlake as one line', async () => {
  clearBaselineRuns();
  const flakes = [];
  const run = (failures) => ({ tests: 5, failed: failures.length, failures });
  const red = { key: JSON.stringify([FILE, ['x']]), label: `${FILE}: x`, comparable: true, mustPass: false, message: 'ENOTEMPTY:\n  rmdir .git' };
  await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, {
    runSnapshot: async () => run([red]),
    rerunFiles: async () => ({ ...run([]), passed: [red.key] }),
    onSuiteFlake: (flake) => flakes.push(flake)
  });
  assert.deepEqual(flakes.map((f) => f.message), ['ENOTEMPTY: rmdir .git']);
});

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-flake-message-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  hive.writeTasks([]);
  const cards = () => hive.tasks().tasks.filter((c) => c.title === TITLE);
  const lines = (card, name) => card.description.split('\n').filter((l) => l.startsWith(`- ${name} (`));
  const see = (name, message) => hive.suiteFlakeSeen(null, { file: FILE, test: name, ...(message ? { message } : {}) });
  // Writes the state a claimed or closed card is in. A done card also takes a new id: card ids are stamped to the
  // millisecond, and a real done card is never as young as the one filed after it.
  const setStatus = (id, status) => hive.writeTasks(hive.tasks().tasks.map((c) => (c.id === id
    ? { ...c, status, ...(status === 'done' ? { id: `${id}-closed` } : { assignee: 'god-1' }) }
    : c)));
  return { hive, cards, lines, see, setStatus };
}

test('the message reaches the log row and the new card', async (t) => {
  const { hive, cards, lines, see } = await floor(t);
  see('a', 'first error');
  assert.match(lines(cards()[0], 'a')[0], /\): first error$/);
  hive.appends.flushSync();
  const row = logText(hive).split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.kind === 'suite-flake');
  assert.equal(row.message, 'first error');
});

for (const status of ['todo', 'doing', 'blocked']) {
  test(`a repeat sighting on a ${status} card replaces that test's line with the newest message`, async (t) => {
    const { hive, cards, lines, see, setStatus } = await floor(t);
    see('a');
    see('a (b)', 'other test');
    setStatus(cards()[0].id, status);
    // A date no new sighting can write, so a replaced one shows even within the same millisecond.
    const SEEN = '2000-01-01T00:00:00.000Z';
    hive.writeTasks(hive.tasks().tasks.map((c) => ({ ...c, description: c.description.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, SEEN) })));
    const other = lines(cards()[0], 'a (b)');
    for (const message of ['first error', 'second error']) {
      see('a', message);
      const own = lines(cards()[0], 'a').filter((l) => !other.includes(l));
      assert.equal(own.length, 1);
      assert.equal(own[0], `- a (${SEEN}, no card): ${message}`);
    }
    const before = cards()[0].description;
    see('a', 'second error');
    see('a');
    assert.equal(cards()[0].description, before, 'the same or no message leaves the card alone');
    assert.deepEqual(lines(cards()[0], 'a (b)'), other);
  });
}

test('a done card is not reused, and a later open card is extended instead of a third one', async (t) => {
  const { cards, lines, see, setStatus } = await floor(t);
  see('a', 'first error');
  const [first] = cards();
  setStatus(first.id, 'done');
  see('a', 'second error');
  assert.equal(cards().length, 2, 'the done card keeps its line, a new card carries the message');
  const followUp = cards().find((c) => c.status !== 'done');
  assert.ok(lines(followUp, 'a')[0].endsWith('): second error'));
  see('a', 'third error');
  assert.equal(cards().length, 2);
  assert.ok(lines(cards().find((c) => c.id === followUp.id), 'a')[0].endsWith('): third error'));
});
