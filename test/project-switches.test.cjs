'use strict';

// Lime's on/off switch per project (12-28: "only have camp work projects that are turned on"): Camp starts and
// resumes nothing on a card of a project that is off, and holds that card as it is until the project is on.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planPoolClaim, poolStallCauses } = loadTs('src/main/poolAssignment.ts');
const { readProjectSwitches, writeProjectSwitches, PROJECT_SWITCHES_FILE } = loadTs('src/main/projectSwitches.ts');
const { cardHeldOff, switchedOffAfter, switchSummary, projectSwitchLines } = loadTs('src/shared/projectSwitches.ts');
const { decideResume } = loadTs('src/main/bootResume.ts');
const { standupProblems } = loadTs('src/main/standupGate.ts');

const PROJECTS = ['Camp', 'Rulings', 'WWR', 'litrpg'];
const card = (id, project, extra = {}) => ({
  id, title: id, status: 'todo', dependsOn: [], priority: 'medium', createdAt: '2026-12-28T10:00:00Z',
  project, assignment: 'pool', kind: 'code', ...extra
});
const doing = (id, project, extra = {}) => card(id, project, { status: 'doing', assignee: 'w1', claimId: 'c-' + id, branch: 'w1/' + id, ...extra });
const ids = (cards) => cards.map((c) => c.id);

async function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-switches-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks(tasks);
  const only = (project) => writeProjectSwitches(hive.root(), { only: project }, PROJECTS, 'lime');
  const allOn = () => writeProjectSwitches(hive.root(), { allOn: true }, PROJECTS, 'lime');
  const ledger = () => hive.readLedger();
  const worker = { id: 'w1', dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: PROJECTS };
  const state = () => ({ workers: [worker], doneHeld: (a, c) => hive.doneHeld(a, c), switchedOff: (c) => hive.heldOff(c) });
  const claim = () => planPoolClaim(ledger(), state())?.cardId ?? null;
  const mail = (id, extra) => {
    const dir = path.join(hive.agentDir('w1'), 'inbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, from: 'harness', to: 'w1', act: 'request', subject: id, body: 'x', timestamp: '2026-12-28T10:00:00Z', ...extra }));
  };
  return { hive, home, only, allOn, ledger, state, claim, mail };
}

test('a todo card of a project that is off is never claimed, even with an idle worker', async (t) => {
  const f = await floor(t, [card('c1', 'Camp')]);
  assert.equal(f.claim(), 'c1');
  f.only('litrpg');
  assert.equal(f.claim(), null);
  assert.deepEqual(poolStallCauses(f.ledger(), f.state()), [], 'the Boss is told of no unservable card');
});

test('a doing card of a project that is off is not resumed or woken for, and is left as it was', async (t) => {
  const f = await floor(t, [doing('c1', 'Camp')]);
  f.only('litrpg');
  const before = f.ledger()[0];
  const resume = decideResume({ record: { agentId: 'w1', cardId: 'c1', provider: 'claude', sessionId: 's' }, provider: 'claude', doingCards: f.hive.resumableCardIds('w1'), transcriptFound: true });
  assert.equal(resume.resume, false);
  assert.equal(resume.miss, 'card-not-doing');
  assert.deepEqual(f.hive.offerCards('w1', f.ledger()).cards, []);
  assert.equal(f.hive.ownWorkReason('w1', f.ledger(), []), null);
  f.hive.reclaimUnavailablePoolCards();
  assert.deepEqual(f.ledger()[0], before);
});

test('its worker takes a card of a project that is on, and gets the held card back', async (t) => {
  const f = await floor(t, [doing('held', 'Camp'), card('next', 'litrpg')]);
  assert.equal(f.claim(), null, 'busy on its doing card');
  f.only('litrpg');
  assert.equal(f.claim(), 'next');
  f.hive.writeTasks(f.ledger().map((c) => (c.id === 'next' ? { ...c, status: 'done', assignee: 'w1' } : c)));
  f.allOn();
  assert.deepEqual(ids(f.hive.offerCards('w1', f.ledger().filter((c) => c.status === 'doing')).cards), ['held']);
  assert.deepEqual(f.hive.resumableCardIds('w1'), ['held']);
  assert.equal(f.ledger()[0].branch, 'w1/held');
});

test('mail about a held card waits unread; other mail and Lime still reach the worker', async (t) => {
  const f = await floor(t, [doing('c1', 'Camp')]);
  f.only('litrpg');
  f.mail('m1', { subject: 'Rework c1' });
  assert.equal(f.hive.ownWorkReason('w1', f.ledger(), f.hive.inbox('w1')), null);
  assert.deepEqual(f.hive.claimNudgeIds('w1', ['m1'], false), []);
  f.mail('m2', { from: 'human', subject: 'about c1' });
  f.mail('m3', { subject: 'something else' });
  assert.deepEqual(f.hive.wakingInbox('w1').map((m) => m.id).sort(), ['m2', 'm3']);
  f.allOn();
  assert.equal(f.hive.wakingInbox('w1').length, 3);
});

test('a review card is held with the card it reviews, and no fresh session starts on a held card', async (t) => {
  const review = card('rv', 'Camp', { reviewOf: { card: 'src' }, assignee: 'w1' });
  const f = await floor(t, [card('src', 'Camp', { status: 'doing', assignee: 'w2' }), review]);
  const started = [];
  f.hive.setFreshStartHook((_a, cardId) => started.push(cardId));
  f.only('litrpg');
  assert.deepEqual(f.hive.offerCards('w1', [review]).cards, []);
  f.hive.startFresh('w1', 'rv');
  assert.deepEqual(started, []);
  f.allOn();
  f.hive.startFresh('w1', 'rv');
  assert.deepEqual(started, ['rv']);
});

test('a worker\'s done for a held card waits in the outbox, so no review starts', async (t) => {
  const f = await floor(t, [doing('c1', 'Camp')]);
  f.only('litrpg');
  const file = path.join(f.hive.agentDir('w1'), 'outbox', '1798134088268-000002-done-c1.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ to: 'boss', act: 'done', cardId: 'c1', subject: 'c1', body: 'finished' }));
  f.hive.routeOnce();
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(ids(f.ledger()), ['c1'], 'no review card opened');
  assert.equal(f.ledger()[0].status, 'doing');
});

test('a card that blocks the merges of a project that is on may run', () => {
  const off = { off: ['Camp', 'WWR'] };
  assert.equal(cardHeldOff(card('a', 'Camp', { blocksMergesOf: 'litrpg' }), off), false);
  assert.equal(cardHeldOff(card('b', 'Camp', { blocksMergesOf: 'WWR' }), off), true);
  assert.equal(cardHeldOff(card('c', 'Camp'), off), true);
  assert.equal(cardHeldOff(card('d', 'Rulings'), { off: ['Rulings'] }), false);
  assert.equal(cardHeldOff(card('e', undefined), off), false);
});

test('no file means all on, and a project added later starts on', async (t) => {
  const f = await floor(t, []);
  assert.deepEqual(readProjectSwitches(f.hive.root()), { off: [] });
  f.only('litrpg');
  assert.equal(cardHeldOff(card('n', 'BrandNew'), readProjectSwitches(f.hive.root())), false);
});

test('a file that does not read keeps the last good list, and with none starts nothing', async (t) => {
  const f = await floor(t, [card('c1', 'Camp'), card('l1', 'litrpg')]);
  f.only('litrpg');
  assert.equal(f.claim(), 'l1');
  const file = path.join(f.hive.root(), PROJECT_SWITCHES_FILE);
  fs.writeFileSync(file, '{ broken');
  const kept = readProjectSwitches(f.hive.root());
  assert.deepEqual(kept.off, ['Camp', 'WWR']);
  assert.match(kept.fault, /project-switches\.json/);

  const g = await floor(t, [card('c1', 'Camp')]);
  fs.writeFileSync(path.join(g.hive.root(), PROJECT_SWITCHES_FILE), '{"off":"Camp"}');
  assert.equal(readProjectSwitches(g.hive.root()).holdAll, true);
  assert.equal(g.claim(), null);
  assert.match(projectSwitchLines(readProjectSwitches(g.hive.root()))[0], /UNREADABLE/);
  assert.match(writeProjectSwitches(g.hive.root(), { project: 'Camp', on: true }, PROJECTS, 'lime').error, /do not read/);
  g.allOn();
  assert.equal(g.claim(), 'c1');
});

test('one change at a time: a switch, only this one, all on', () => {
  const projects = ['Camp', 'WWR', 'litrpg'];
  assert.deepEqual(switchedOffAfter({ off: [] }, { project: 'WWR', on: false }, projects), { off: ['WWR'] });
  assert.deepEqual(switchedOffAfter({ off: ['Camp', 'WWR'] }, { project: 'WWR', on: true }, projects), { off: ['Camp'] });
  assert.deepEqual(switchedOffAfter({ off: [] }, { only: 'litrpg' }, projects), { off: ['Camp', 'WWR'] });
  assert.deepEqual(switchedOffAfter({ off: ['Camp'] }, { allOn: true }, projects), { off: [] });
  assert.match(switchedOffAfter({ off: [] }, { only: 'nope' }, projects).error, /nope/);
  assert.equal(switchSummary({ projects, off: ['Camp', 'WWR'] }), '1 of 3 on');
  assert.equal(switchSummary({ projects, off: [] }), '');
});

test('the standup names no held card', () => {
  const tasks = { tasks: [card('c1', 'Camp', { assignment: undefined })] };
  assert.equal(standupProblems({ agents: [] }, tasks).length, 1);
  assert.deepEqual(standupProblems({ agents: [] }, tasks, 600, Date.now(), [], { heldOff: (c) => cardHeldOff(c, { off: ['Camp'] }) }), []);
});
