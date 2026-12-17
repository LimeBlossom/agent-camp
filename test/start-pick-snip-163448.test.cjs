'use strict';

/**
 * Snip 2026-12-08 16:34:48 (Tepig, 10:10 CST): a worker was spawned with "Nothing is assigned to
 * you yet" while it owned two doing cards. Both carried `review` (waiting on boss-review), so the
 * session pick (openCards drops derived-blocked cards) was empty, yet the wake rule
 * (dormantWakeReason ignores derived waits) still counted them and the renderer's dormant loop
 * woke the agent onto an empty pick. These pin one rule for both, and a start prompt that never
 * tells an agent with open cards that nothing is assigned.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { dormantWakeReason, sessionCards, startPromptText } = loadTs('src/shared/dormantWake.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOTHING = /Nothing is assigned to you yet/;
const T0 = '2026-12-08T15:00:00.000Z';
const STEPS = [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }];

/** One card per derived wait openCards treats as blocked (shared/waitingOn.ts computeWaitingOn). */
const WAITS = {
  'boss-review': { review: { requestedAt: T0 } },
  verifying: { verifying: { branch: 'tep/x', since: T0 } },
  'unity-broker': { unityBroker: { id: 'u1' } },
  'open-broker-request': { openBrokerRequest: true },
  'closing-time': { parkedAt: T0 },
  'boss-triage': { bossTriage: { at: T0, reason: 'scope' } }
};

const card = (id, extra = {}) => ({ id, title: `Card ${id}`, assignee: 'tep', status: 'doing', project: 'Studio', createdAt: T0, ...extra });

/** Tepig at 10:10 CST: 2298 in Boss review after its round-2 done, 2411 in Boss review after its replayed done. */
const tepigLedger = () => [
  card('t-2298', { steps: STEPS, sendBacks: 2, testsReady: { branch: 'tep/2298', head: 'be816f6', then: 'implement' }, testsCheckpoint: { state: 'done' }, review: { requestedAt: '2026-12-08T15:57:35.016Z' } }),
  card('t-2411', { steps: STEPS, testsReady: { branch: 'tep/2411', head: '2006093', then: 'implement' }, testsCheckpoint: { state: 'done' }, review: { requestedAt: '2026-12-08T16:08:55.180Z' } })
];

const ids = (list) => list.map((c) => c.id).sort();

// ── one rule: what wakes an agent is what its session pick can name ─────────────────

test('a card waiting on anyone (review, verify, broker, closing time, triage) neither wakes its agent nor is picked', () => {
  for (const [kind, wait] of Object.entries(WAITS)) {
    const tasks = [card('w1', wait)];
    assert.deepEqual(sessionCards('tep', tasks), [], `${kind}: the session pick drops it`);
    assert.equal(dormantWakeReason('tep', tasks, []), null, `${kind}: so the wake rule must not count it`);
  }
});

test('the wake rule counts exactly the cards the session pick names', () => {
  const tasks = [
    card('open-doing'),
    card('open-todo', { status: 'todo' }),
    ...Object.entries(WAITS).map(([kind, wait]) => card(`waits-${kind}`, wait)),
    card('asked', { humanQA: [{ q: 'which?', askedAt: T0 }] }),
    card('shelved', { status: 'todo', backloggedAt: T0 }),
    card('needs-dep', { status: 'todo', dependsOn: ['dep'] }),
    { id: 'dep', title: 'Dep', assignee: 'other', status: 'doing', createdAt: T0 }
  ];
  assert.deepEqual(ids(sessionCards('tep', tasks)), ['open-doing', 'open-todo']);
  assert.deepEqual([...(dormantWakeReason('tep', tasks, [])?.taskIds ?? [])].sort(), ['open-doing', 'open-todo']);
});

test("Tepig's 10:10 CST ledger (both doing cards in Boss review, no mail) does not wake it", () => {
  assert.equal(dormantWakeReason('tep', tepigLedger(), []), null);
});

// ── the start prompt names the session card ────────────────────────────────────────

async function spawnPrompt(t, tasks, inbox = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-start-pick-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  hive.ensureHive();
  const root = path.join(home, 'hive');
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'Studio', repo: null }]));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }));
  for (const m of inbox) {
    const dir = path.join(root, 'agents', 'tep', 'inbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${m.id}.json`), JSON.stringify(m));
  }
  const spawn = await hive.ensureAgent({ id: 'tep', name: 'Tep', provider: 'codex', cwd: home });
  return { text: spawn.args[spawn.args.length - 1], log: hive.logTail(200) };
}

test('an agent with a doing card mid-rework spawns with that card named', async (t) => {
  const rework = card('rw-1', {
    steps: STEPS,
    stepsDone: [{ step: 1, summary: 'red tests', at: T0 }],
    sendBacks: 1,
    sendBackHistory: [{ answer: 'Rework rw-1: two review findings', when: T0 }],
    testsReady: { branch: 'tep/rw-1', head: 'abc1234', then: 'implement' },
    testsCheckpoint: { state: 'done' },
    notes: 'rework from god: Rework rw-1: two review findings'
  });
  const mail = { id: 'm-rework', from: 'god', to: 'tep', act: 'request', subject: 'Rework rw-1: two review findings', rework: 'rw-1' };
  const { text } = await spawnPrompt(t, [rework], [mail]);
  assert.match(text, /Task `rw-1` \(doing\)/);
  assert.match(text, /Start with `rw-1`/);
  assert.doesNotMatch(text, NOTHING);
});

test('an agent with a doing card on step 1 spawns with that card named', async (t) => {
  const { text } = await spawnPrompt(t, [card('s1-1', { steps: STEPS })]);
  assert.match(text, /Task `s1-1` \(doing\)/);
  assert.match(text, /Start with `s1-1`/);
  assert.doesNotMatch(text, NOTHING);
});

test('an agent with no open card is the only one told nothing is assigned', async (t) => {
  const none = await spawnPrompt(t, [card('gone', { status: 'done' })]);
  assert.match(none.text, NOTHING);
  const shelved = await spawnPrompt(t, [card('later', { status: 'todo', backloggedAt: T0 })]);
  assert.match(shelved.text, NOTHING, 'a shelved Backlog card is not work the agent owns now');
});

test('an agent whose open cards all wait on others is told which, not that nothing is assigned', async (t) => {
  const { text } = await spawnPrompt(t, tepigLedger());
  assert.doesNotMatch(text, NOTHING);
  assert.match(text, /`t-2298`/);
  assert.match(text, /`t-2411`/);
  assert.match(text, /waiting on review/, 'card 858: the boss-review kind is gone; a bare review reads as review');
  assert.match(text, /Reply "ready"/, 'it still waits rather than working a card in review');
  assert.doesNotMatch(text, /Start with/);
});

// ── the fallback: an empty pick never hides the agent's open cards ──────────────────

const base = { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 'my', tasksPath: 'tj', inboxDir: 'in', tasks: [], messages: [] };

test('an empty pick with open unblocked cards lists them instead of "nothing assigned"', () => {
  const text = startPromptText({ ...base, owned: [{ id: 'o-1', title: 'Open card', status: 'doing', waitingOn: [] }] });
  assert.doesNotMatch(text, NOTHING);
  assert.match(text, /Task `o-1` \(doing\): Open card/);
  assert.match(text, /Start with `o-1`/);
});

test('an empty pick with only waiting cards names each wait', () => {
  const text = startPromptText({ ...base, owned: [{ id: 'r-1', title: 'In review', status: 'doing', waitingOn: ['boss-review'] }] });
  assert.doesNotMatch(text, NOTHING);
  assert.match(text, /`r-1`[^\n]*boss-review/);
  assert.match(text, /Reply "ready"/);
});

test('no owned cards keeps the nothing-assigned line', () => {
  assert.match(startPromptText({ ...base, owned: [] }), NOTHING);
  assert.match(startPromptText(base), NOTHING);
});
