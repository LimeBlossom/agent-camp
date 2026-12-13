'use strict';

/** Card 2273: a mail naming a held card makes that card the session card; the floor reads it too. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { sessionCards, mailedCardId } = loadTs('src/shared/dormantWake.ts');
const { currentCard, cardTagsFor } = loadTs('src/shared/agentCurrentCard.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { createAgentPicker } = loadTs('src/main/agentPick.ts');

const ledger = () => [
  { id: 'hard-splat', assignee: 'cha', status: 'todo', priority: 'high', difficulty: 'hard', kind: 'splat', createdAt: '2026-12-07T00:00:00Z' },
  { id: 'camp-chrome', assignee: 'cha', status: 'todo', priority: 'normal', difficulty: 'normal', kind: 'code', createdAt: '2026-12-07T02:00:00Z' }
];

test('a mail whose subject names a held card makes it the session card', () => {
  const mail = [{ id: 'm1', from: 'god', to: 'cha', act: 'request', subject: 'Please do camp-chrome now' }];
  assert.equal(sessionCards('cha', ledger(), mail)[0].id, 'camp-chrome');
  assert.equal(sessionCards('cha', ledger())[0].id, 'hard-splat');
});

test('in_reply_to carrying the card id counts; an unheld card id does not', () => {
  const cards = ledger();
  assert.equal(mailedCardId(cards, [{ from: 'god', to: 'cha', act: 'inform', in_reply_to: 'camp-chrome' }]), 'camp-chrome');
  assert.equal(mailedCardId(cards, [{ from: 'god', to: 'cha', act: 'request', subject: 'about other-card' }]), undefined);
});

test('the floor shows the session card while the agent works', () => {
  const tasks = ledger();
  tasks[0].status = 'doing';
  assert.equal(currentCard(tasks, 'cha', { working: true }).id, 'hard-splat');
  assert.equal(currentCard(tasks, 'cha', { working: true, sessionCardId: 'camp-chrome' }).id, 'camp-chrome');
  assert.equal(currentCard(tasks, 'cha', { working: false, sessionCardId: 'camp-chrome' }).id, 'camp-chrome');
  assert.equal(currentCard(tasks, 'cha', { working: false }).id, 'hard-splat');
  assert.equal(cardTagsFor(tasks, [{ id: 'cha', status: 'working', sessionCardId: 'camp-chrome' }]).cha.ids[0], 'camp-chrome');
});

test('model pick (index.ts sessionCard -> sessionCards with inbox) picks the mailed card like the prompt', () => {
  const src = indexSource();
  const fnStart = src.indexOf('function sessionCard(');
  const fnBody = src.slice(fnStart, src.indexOf('\n}', fnStart));
  assert.match(fnBody, /sessionCards\(.*hive\.inbox\(agentId\)/, 'index.ts sessionCard passes inbox into sessionCards');

  const tasks = ledger();
  const mail = [{ id: 'm1', from: 'god', to: 'cha', act: 'request', subject: 'Work on camp-chrome' }];
  const pickedCards = [];
  const picker = createAgentPicker({
    now: () => 1000,
    nextCard: (id) => sessionCards(id, tasks, mail)[0],
    walk: (_id, step, card) => {
      pickedCards.push(card?.id);
      return {
        tiers: ['medium'],
        difficulty: card?.difficulty ?? 'normal',
        walk: [{ tier: 'medium', entry: { provider: 'claude', model: card?.difficulty === 'hard' ? 'claude-opus-4-6' : 'claude-sonnet-4-6' }, preferred: true }],
        excluded: [],
        reservedAway: [],
        notes: []
      };
    },
    pin: () => null,
    usable: () => true,
    readings: () => ({}),
    candidateOf: (_id, e) => ({ engine: e.provider, entry: e, ok: true, headroom: 100 }),
    ledger: () => {}
  });
  const pick = picker.choose({ agentId: 'cha', isGod: false });
  assert.equal(pickedCards[0], 'camp-chrome');
  assert.equal(pick.entry?.model, 'claude-sonnet-4-6', 'model pick uses the mailed normal card, not the hard splat card');
});

test('logCardSwitch skips pre-existing doing cards and logs a newly started card once', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-switch-2273-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  hive.ensureHive();
  const root = path.join(home, 'hive');
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'Studio', repo: null }]));
  const tasksPath = path.join(root, 'tasks.json');
  const writeTasks = (tasks) => fs.writeFileSync(tasksPath, JSON.stringify({ tasks }, null, 2));

  writeTasks([
    { id: 'pre-doing', title: 'Pre-existing doing', status: 'doing', assignee: 'cha', priority: 'high', project: 'Studio', createdAt: '2026-12-07T00:00:00Z' },
    { id: 'camp-chrome', title: 'Mailed card', status: 'todo', assignee: 'cha', priority: 'normal', project: 'Studio', createdAt: '2026-12-07T01:00:00Z' },
    { id: 'other-card', title: 'Other card', status: 'todo', assignee: 'cha', priority: 'low', project: 'Studio', createdAt: '2026-12-07T02:00:00Z' }
  ]);
  const inboxDir = path.join(root, 'agents', 'cha', 'inbox');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.writeFileSync(path.join(inboxDir, 'm1.json'), JSON.stringify({
    id: 'm1', from: 'god', to: 'cha', act: 'request', subject: 'Please do camp-chrome', requires_reply: true, created_at: '2026-12-07T02:00:00Z'
  }));

  await hive.ensureAgent({ id: 'cha', name: 'Cha', provider: 'claude', cwd: home });
  assert.equal(hive.sessionCardOf('cha'), 'camp-chrome');

  hive.refreshTaskViews(true);
  // Async flush: flushWritesSync skips an append already in flight, so a busy machine missed the line.
  const readSwitches = async () => {
    await hive.flushWrites();
    const logPath = path.join(root, 'log.jsonl');
    if (!fs.existsSync(logPath)) return [];
    return fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === 'session-card-switch');
  };
  assert.equal((await readSwitches()).length, 0, 'pre-existing doing card must not log a switch');

  writeTasks([
    { id: 'pre-doing', title: 'Pre-existing doing', status: 'doing', assignee: 'cha', priority: 'high', project: 'Studio', createdAt: '2026-12-07T00:00:00Z' },
    { id: 'camp-chrome', title: 'Mailed card', status: 'todo', assignee: 'cha', priority: 'normal', project: 'Studio', createdAt: '2026-12-07T01:00:00Z' },
    { id: 'other-card', title: 'Other card', status: 'doing', assignee: 'cha', priority: 'low', project: 'Studio', createdAt: '2026-12-07T02:00:00Z' }
  ]);
  hive.refreshTaskViews(true);
  hive.refreshTaskViews(true);
  const switches = await readSwitches();
  assert.equal(switches.length, 1, 'newly started doing card logs once');
  assert.deepEqual({ agentId: switches[0].agentId, from: switches[0].from, to: switches[0].to }, { agentId: 'cha', from: 'camp-chrome', to: 'other-card' });
});
