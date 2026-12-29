'use strict';
// Unity is a scripted fake child (no fork); the request and results files live on a fake disk under the broker.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

/**
 * task-20261205151845-1907: a worker that blocks its own card while it waits on a Unity
 * request gets the card back when the request finishes. The request carries the card as a
 * typed cardId. Card 2493: the result goes on the card (jobResults) and moves it to todo, with no mail; a
 * card still blocked N minutes after the result is reported to the Boss. A
 * queued or running request keeps its card out of the no-model-progress alert.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
let fs; // the current test's fake disk
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');

const {
  UnityBroker,
  cardResumeRefusal,
  unityPromptText,
  UNITY_RESULT_BOSS_NOTICE_MIN_DEFAULT
} = loadTs('src/main/unityBroker.ts');
const { noProgressPendingWork } = loadTs('src/main/quotaWatch.ts');

const LINUX = { skip: process.platform !== 'linux' };
const MIN = 60_000;
const START_MS = Date.parse('2026-12-05T18:00:00Z');

// Each test gets a fresh fake disk (installed under the broker and the asset mounts) and a root path on it.
function tmp(t, prefix) {
  fs = installFakeDisk(t, START_MS);
  return '/fake/' + prefix;
}

function unityProject(dir) {
  fs.mkdirSync(path.join(dir, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  return dir;
}

/** A card the worker a1 blocked while it waits on its Unity request. */
function blockedCard(id, extra = {}) {
  return { id, assignee: 'a1', status: 'doing', unityBroker: { at: '2026-12-05T17:50:00Z' }, notes: '2026-12-05 17:50 waiting on Unity broker: r1', ...extra };
}

/** Broker with fake card reads and writes, a stand-in bwrap and Unity, and a clock the test moves. */
function fixture(t, { cards = {} } = {}) {
  const home = tmp(t, 'md-card-resume-');
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const proj = unityProject(path.join(ws, 'Game'));
  const queue = path.join(hive, 'agents', 'a1', 'unity-requests');
  fs.mkdirSync(queue, { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '', { mode: 0o755 });

  const clock = { now: START_MS };
  const store = { ...cards };
  const notes = [];
  const logs = [];
  const resumes = [];
  // A fresh broker over the same hive and ledger: what a Camp restart is.
  const makeBroker = (over = {}) => new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: (id) => (id === 'a1' ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: (id, subject, body) => notes.push({ id, subject, body }),
    log: (e) => logs.push(e),
    card: (id) => store[id] ?? null,
    activeCardsOf: (agentId) => Object.values(store).filter((c) => c.assignee === agentId && (c.status === 'doing' || c.status === 'blocked' || c.unityBroker)).map((c) => c.id),
    jobStarted: (agentId, cardId) => {
      if (!store[cardId] || store[cardId].assignee !== agentId) return false;
      store[cardId] = { ...store[cardId], unityBroker: { at: 'now' } };
      return true;
    },
    jobResult: (agentId, cardId, entry, move) => {
      resumes.push({ id: cardId, entry, move });
      const c = store[cardId];
      if (!c || c.assignee !== agentId || c.status === 'done') return 'not-applied';
      const jobResults = [...(c.jobResults ?? []), entry];
      store[cardId] = move ? { ...c, status: 'todo', unityBroker: undefined, jobResults } : { ...c, jobResults };
      return move ? 'moved' : 'recorded';
    },
    now: () => clock.now,
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    packageCacheSource: () => null, // no package seeding, so no git probe of the project
    io: fakeBrokerIo({ onSpawn: (child) => setImmediate(() => child.emit('exit', 0, null)) }).io,
    wrapUnityScope: (unit, gaming, file, args) => ({ file, args, scoped: false }),
    killGraceSec: 1,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    ...over
  }));
  const broker = makeBroker();
  const request = (name, body) => {
    const f = path.join(queue, name);
    fs.writeFileSync(f, JSON.stringify({ project: proj, ...body }));
    return f;
  };
  return { hive, proj, queue, broker, makeBroker, notes, logs, resumes, store, clock, request };
}

const bossNotes = (f) => f.notes.filter((n) => n.id === 'boss');

test('cardResumeRefusal: a card its assignee blocked while waiting on a request is resumable', () => {
  assert.equal(cardResumeRefusal(blockedCard('c1'), 'a1'), null);
});

test('cardResumeRefusal: a card that is not blocked, belongs to someone else, or is held for a reason of its own is left alone', () => {
  assert.match(cardResumeRefusal({ ...blockedCard('c1'), unityBroker: undefined }, 'a1'), /not blocked/);
  assert.match(cardResumeRefusal(blockedCard('c1', { assignee: 'other' }), 'a1'), /assignee/);
  assert.match(cardResumeRefusal(blockedCard('c1', { parkedFrom: 'doing', parkedAt: '2026-12-05T17:00Z' }), 'a1'), /parked/);
  assert.match(cardResumeRefusal(blockedCard('c1', { backloggedAt: '2026-12-05T17:00Z' }), 'a1'), /backlog/);
  assert.match(cardResumeRefusal(blockedCard('c1', { supersededBy: 'c9' }), 'a1'), /superseded/);
  const asked = { humanQA: [{ q: 'Which build?', askedAt: '2026-12-05T17:55Z' }] };
  assert.match(cardResumeRefusal(blockedCard('c1', asked), 'a1'), /question/);
  const answered = { humanQA: [{ q: 'Which build?', askedAt: '2026-12-05T17:55Z', a: 'the dev one' }] };
  assert.equal(cardResumeRefusal(blockedCard('c1', answered), 'a1'), null, 'an answered question no longer holds the card');
  const inReview = blockedCard('c1', { review: { requestedAt: '2026-12-05T17:58Z' }, notes: 'done work' });
  assert.match(cardResumeRefusal(inReview, 'a1'), /merge review/);
});

test('the request file may name the card it blocks, and an invalid card id is refused', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1') } });
  const bad = await f.broker.handle('a1', f.request('bad.json', { args: ['-projectPath', '/etc'], cardId: '../c1' }));
  assert.equal(bad.result.ok, false);
  assert.match(bad.result.reason, /cardId/);
  assert.equal(f.resumes.length, 0, 'a refused id resumes nothing');
});

test('a request that is rejected after its card blocked moves the card to todo with the result on it (card 2493)', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1') } });
  const out = await f.broker.handle('a1', f.request('r1.json', { args: ['-projectPath', '/etc'], cardId: 'c1' }));
  assert.equal(out.status, 'done');
  assert.equal(f.store.c1.status, 'todo', 'the result moves the card to todo for a fresh session');
  assert.equal(f.resumes.length, 1);
  assert.equal(f.resumes[0].id, 'c1');
  assert.equal(f.resumes[0].move, true);
  assert.match(f.resumes[0].entry.summary, /Unity request r1 /);
  assert.equal(f.resumes[0].entry.resultPath, out.resultPath);
  assert.equal(f.notes.filter((n) => n.id === 'a1').length, 0, 'no mail: the card carries the result');
  assert.ok(f.logs.some((e) => e.kind === 'job-result-to-card' && e.cardId === 'c1' && e.reqId === 'r1'));
  assert.deepEqual(bossNotes(f), [], 'a moved card does not alert the Boss');
});

test('a Unity run that finishes returns the card it was submitted for to todo with the result', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1') } });
  const out = await f.broker.handle('a1', f.request('cs-fep-edit-3.json', { executeMethod: 'Probe.Run', args: ['-quit'], cardId: 'c1' }));
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
  assert.equal(f.store.c1.status, 'todo');
  assert.equal(f.store.c1.jobResults[0].ok, true);
});

test('card 2493: a request for a doing card holds it from intake, so the worker can end its turn; the result moves it', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: { id: 'c1', assignee: 'a1', status: 'doing' } } });
  await f.broker.handle('a1', f.request('r2.json', { args: ['-projectPath', '/etc'], cardId: 'c1' }));
  assert.equal(f.store.c1.status, 'todo');
  assert.equal(f.resumes.length, 1);
  assert.equal(f.notes.filter((n) => n.id === 'a1').length, 0);
});

test('a card blocked by someone else is not resumed by a request an agent filed against it', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1', { assignee: 'other' }) } });
  await f.broker.handle('a1', f.request('r3.json', { args: ['-projectPath', '/etc'], cardId: 'c1' }));
  assert.equal(f.store.c1.status, 'doing');
  assert.equal(f.resumes.length, 0);
});

test('a card still blocked after its result is reported to the Boss once, N minutes later', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1', { humanQA: [{ q: 'Which build?', askedAt: '2026-12-05T17:55Z' }] }) } });
  await f.broker.handle('a1', f.request('r4.json', { args: ['-projectPath', '/etc'], cardId: 'c1' }));
  assert.equal(f.store.c1.status, 'doing', 'the open question keeps it blocked');
  assert.equal(f.resumes.length, 0, 'a card held for a question is not resumed at all');
  await f.broker.tick();
  assert.deepEqual(bossNotes(f), [], 'no alert before the window');
  f.clock.now += (UNITY_RESULT_BOSS_NOTICE_MIN_DEFAULT - 1) * MIN;
  await f.broker.tick();
  assert.deepEqual(bossNotes(f), [], 'still inside the window');
  f.clock.now += MIN;
  await f.broker.tick();
  assert.equal(bossNotes(f).length, 1);
  assert.match(bossNotes(f)[0].body, /c1/);
  assert.match(bossNotes(f)[0].body, /r4/);
  f.clock.now += 60 * MIN;
  await f.broker.tick();
  assert.equal(bossNotes(f).length, 1, 'the Boss hears it once');
});

test('a card the worker got back before the window ends is not reported to the Boss', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1', { humanQA: [{ q: 'Which build?', askedAt: '2026-12-05T17:55Z' }] }) } });
  await f.broker.handle('a1', f.request('r5.json', { args: ['-projectPath', '/etc'], cardId: 'c1' }));
  f.store.c1 = { ...f.store.c1, status: 'doing', unityBroker: undefined, humanQA: [{ q: 'Which build?', askedAt: '2026-12-05T17:55Z', a: 'main', answeredAt: '2026-12-05T18:00Z' }] };
  f.clock.now += (UNITY_RESULT_BOSS_NOTICE_MIN_DEFAULT + 1) * MIN;
  await f.broker.tick();
  assert.deepEqual(bossNotes(f), []);
});

test('a queued or running request keeps its card reported as waiting, and a finished one releases it', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1') } });
  const queued = f.request('queued.json', { executeMethod: 'Probe.Run', args: ['-quit'], cardId: 'c1' });
  assert.deepEqual([...f.broker.waitingCardIds('a1')], ['c1']);
  // A claimed run sits in .running until it finishes; it still counts as waiting.
  const running = path.join(f.queue, '.running');
  fs.mkdirSync(running, { recursive: true });
  fs.renameSync(queued, path.join(running, 'queued.json'));
  assert.deepEqual([...f.broker.waitingCardIds('a1')], ['c1'], 'a claimed run still waits');
  fs.rmSync(path.join(running, 'queued.json'));
  f.request('r6.json', { args: ['-projectPath', '/etc'], cardId: 'c1' });
  await f.broker.tick();
  assert.deepEqual([...f.broker.waitingCardIds('a1')], [], 'a finished run no longer waits');
});

test('a request that names no card is linked to the worker\'s only active card when it is filed', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: { id: 'c1', assignee: 'a1', status: 'doing', notes: '' } } });
  const file = f.request('linked.json', { executeMethod: 'Probe.Run', args: ['-quit'] });
  const out = await f.broker.handle('a1', file);
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
  assert.equal(f.store.c1.status, 'todo', 'card 2493: the linked card gets the result and moves');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.queue, '.done', 'linked.json'), 'utf8')).cardId, 'c1');
});

test('card 1981: a request that names no card is refused while the only active card of the worker is blocked', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1') } });
  const out = await f.broker.handle('a1', f.request('blocked-nocard.json', { executeMethod: 'Probe.Run', args: ['-quit'] }));
  assert.equal(out.result.ok, false);
  assert.match(out.result.reason, /your card c1 is blocked: pass cardId to link this run to it/);
  assert.equal(f.store.c1.status, 'doing');
  assert.equal(f.resumes.length, 0);
});

test('card 1981: a request naming its own blocked card links it, and the result moves it to todo', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1') } });
  const out = await f.broker.handle('a1', f.request('run-blocked.json', { executeMethod: 'Probe.Run', args: ['-quit'], cardId: 'c1' }));
  assert.equal(out.status, 'done');
  assert.equal(f.store.c1.status, 'todo', 'the result moves the card to todo');
  assert.equal(f.store.c1.jobResults.length, 1);
});

test('card 1981: a blocked card with an open question for Lime is not resumed by a run that names it', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1', { humanQA: [{ q: 'ship it?' }] }) } });
  await f.broker.handle('a1', f.request('qa.json', { executeMethod: 'Probe.Run', args: ['-quit'], cardId: 'c1' }));
  assert.equal(f.store.c1.status, 'doing');
  assert.equal(f.resumes.length, 0);
});

test('a request filed while the worker holds two active cards is refused, with a mail asking for cardId, and runs nothing', LINUX, async (t) => {
  const cards = { c1: { id: 'c1', assignee: 'a1', status: 'doing', notes: '' }, c2: blockedCard('c2') };
  const f = fixture(t, { cards });
  const out = await f.broker.handle('a1', f.request('unlinked.json', { executeMethod: 'Probe.Run', args: ['-quit'] }));
  assert.equal(out.result.ok, false);
  assert.match(out.result.reason, /2 active cards/);
  assert.match(out.result.reason, /add "cardId"/);
  assert.ok(fs.existsSync(path.join(f.queue, '.failed', 'unlinked.json')), 'the refused request is archived as failed');
  const mail = f.notes.find((n) => n.id === 'a1');
  assert.match(mail.body, /cardId/, 'the worker is mailed what to add');
  assert.equal(f.store.c2.status, 'doing', 'nothing is resumed');
  assert.equal(f.store.c1.status, 'doing');
});

test('a request naming its card while the worker holds two active cards runs and links to that card', LINUX, async (t) => {
  const cards = { c1: { id: 'c1', assignee: 'a1', status: 'doing', notes: '' }, c2: { id: 'c2', assignee: 'a1', status: 'doing', notes: '' } };
  const f = fixture(t, { cards });
  const out = await f.broker.handle('a1', f.request('named.json', { executeMethod: 'Probe.Run', args: ['-quit'], cardId: 'c1' }));
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
});

test('a Boss notice owed for a card survives a Camp restart and is sent once', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1', { humanQA: [{ q: 'Which build?', askedAt: '2026-12-05T17:55Z' }] }) } });
  await f.broker.handle('a1', f.request('rs1.json', { args: ['-projectPath', '/etc'], cardId: 'c1' }));
  assert.equal(f.store.c1.status, 'doing');
  // Camp restarts inside the window: the in-memory watch is gone.
  f.clock.now += 2 * MIN;
  const restarted = f.makeBroker();
  f.clock.now += UNITY_RESULT_BOSS_NOTICE_MIN_DEFAULT * MIN;
  await restarted.tick();
  assert.equal(bossNotes(f).length, 1, 'the restarted broker reports the card once');
  assert.match(bossNotes(f)[0].body, /c1/);
  assert.match(bossNotes(f)[0].body, /rs1/);
  // A second restart must not report it again.
  await f.makeBroker().tick();
  await restarted.tick();
  await f.broker.tick(); // the original broker too: its own watch was settled by the restarted one's notice
  assert.equal(bossNotes(f).length, 1, 'a reported notice is not repeated after another restart');
});

function writeWatch(f, run, cardId, reqId, dueMs) {
  const dir = path.join(f.hive, 'agents', 'a1', 'unity-results', run);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'boss-watch.json'), JSON.stringify({ cardId, agentId: 'a1', reqId, resultPath: path.join(dir, 'result.json'), dueMs, notified: false }));
}

test('watches are restored on a later tick when the first tick ran with no hive root', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1') } });
  writeWatch(f, 'r1', 'c1', 'r1', START_MS + MIN);
  let root = null;
  const b = f.makeBroker({ hiveRoot: () => root });
  f.clock.now += 10 * MIN;
  await b.tick();
  assert.equal(bossNotes(f).length, 0, 'no root, nothing restored yet');
  root = f.hive;
  await b.tick();
  assert.equal(bossNotes(f).length, 1, 'restored once the root exists');
});

test('two unsettled watches for one card: the latest run wins, whatever order readdir lists them', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1'), c2: blockedCard('c2') } });
  writeWatch(f, 'a-new', 'c1', 'new1', START_MS + 5 * MIN);
  writeWatch(f, 'z-old', 'c1', 'old1', START_MS + MIN);
  writeWatch(f, 'a-old', 'c2', 'old2', START_MS + MIN);
  writeWatch(f, 'z-new', 'c2', 'new2', START_MS + 5 * MIN);
  const b = f.makeBroker();
  f.clock.now += 10 * MIN;
  await b.tick();
  const bodies = bossNotes(f).map((n) => n.body);
  assert.equal(bodies.length, 2);
  assert.ok(bodies.some((x) => /new1/.test(x)) && bodies.some((x) => /new2/.test(x)));
  assert.ok(!bodies.some((x) => /old[12]/.test(x)));
});

test('a card the worker blocked for another reason after filing is not resumed by the finished run, and draws no Boss notice', LINUX, async (t) => {
  const f = fixture(t, { cards: { c1: blockedCard('c1', { unityBroker: undefined, humanQA: [{ q: 'Which palette?', askedAt: '2026-12-05T17:50Z' }], notes: '2026-12-05 17:50 waiting on Lime to pick the palette' }) } });
  await f.broker.handle('a1', f.request('unrelated.json', { args: ['-projectPath', '/etc'], cardId: 'c1' }));
  assert.equal(f.store.c1.status, 'doing', 'a card blocked for its own reason stays blocked');
  assert.equal(f.resumes.length, 0);
  // The body quotes its result path, which sits under a random temp dir; take that out before looking for the id.
  const wake = f.notes.find((n) => n.id === 'a1').body.split(path.dirname(f.hive)).join('<home>');
  assert.doesNotMatch(wake, /c1/, 'the wake says nothing about the card');
  f.clock.now += (UNITY_RESULT_BOSS_NOTICE_MIN_DEFAULT + 1) * MIN;
  await f.broker.tick();
  assert.deepEqual(bossNotes(f), [], 'no Unity notice for a card not waiting on Unity');
});

test('the Unity prompt carries no cardId how-to (the refusal text teaches it)', () => {
  const text = unityPromptText('/q', '/r', null);
  assert.doesNotMatch(text, /cardId/);
});

test('no-progress alert: a card with a Unity request queued or running is not pending work', () => {
  const tasks = [
    { id: 'c1', assignee: 'a1', status: 'doing' },
    { id: 'c2', assignee: 'a1', status: 'doing' }
  ];
  const plain = noProgressPendingWork('a1', tasks, []);
  assert.deepEqual(plain?.taskIds, ['c1', 'c2']);
  const waiting = noProgressPendingWork('a1', tasks, [], new Set(['c1']));
  assert.deepEqual(waiting?.taskIds, ['c2'], 'only the card that is not waiting on a run is pending');
  assert.equal(noProgressPendingWork('a1', tasks.slice(0, 1), [], new Set(['c1'])), null, 'nothing else pending: no alert');
});

// A worker with several active cards names none: the card is read off the project's worktree.
const A = 'task-20261205151845-92';
const B = 'task-20261205151845-925';
const C = 'task-20261205151845-930';
const RUN = { executeMethod: 'Probe.Run', args: ['-quit'] };
const held = (over = {}) => Object.fromEntries([A, B, C].map((id) => [id, { id, assignee: 'a1', status: 'doing', notes: '', ...over[id] }]));
const onBranch = (dir, branch) => {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), branch ? `ref: refs/heads/${branch}\n` : 'a'.repeat(40) + '\n');
};
const linkedIn = (f, name) => JSON.parse(fs.readFileSync(path.join(f.queue, '.done', name), 'utf8')).cardId;
const derived = (f) => f.logs.filter((e) => e.kind === 'unity-card-derived').map((e) => e.cardId);

/** Runs one unnamed request and checks it was run for `card`. */
async function runsFor(f, card, body = {}) {
  const out = await f.broker.handle('a1', f.request('named-none.json', { ...RUN, ...body }));
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
  assert.equal(linkedIn(f, 'named-none.json'), card);
  assert.deepEqual(derived(f), [card]);
  assert.equal(f.store[card].status, 'todo');
}

async function refused(f, ...says) {
  const out = await f.broker.handle('a1', f.request('refused.json', RUN));
  assert.equal(out.result.ok, false);
  for (const s of says) assert.match(out.result.reason, s);
  assert.equal(f.resumes.length, 0);
  assert.deepEqual(derived(f), []);
}

test('several active cards: the branch of the worktree names the card', LINUX, async (t) => {
  const f = fixture(t, { cards: held() });
  // A linked worktree: .git is a file and the request names a project below its root.
  const tree = path.dirname(f.proj);
  const gitdir = path.join(tree, '..', 'repo', '.git', 'worktrees', 'ws');
  fs.mkdirSync(gitdir, { recursive: true });
  fs.writeFileSync(path.join(gitdir, 'HEAD'), `ref: refs/heads/a1/${B}\n`);
  fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${gitdir}\n`);
  await runsFor(f, B);
});

test('several active cards: a recorded branch wins over a card id in the branch name', LINUX, async (t) => {
  const f = fixture(t, { cards: held({ [C]: { testsReady: { branch: `a1/${A}` } } }) });
  onBranch(f.proj, `a1/${A}`);
  await runsFor(f, C);
});

test('several active cards: a recorded worktree names the card', LINUX, async (t) => {
  const f = fixture(t, { cards: held() });
  f.store[C].testsReady = { worktree: f.proj };
  onBranch(f.proj, null);
  await runsFor(f, C);
});

test('several active cards: the card number in the worktree folder names the card', LINUX, async (t) => {
  const f = fixture(t, { cards: held() });
  const proj = unityProject(path.join(path.dirname(f.proj), 'Game-925'));
  onBranch(proj, 'spare');
  await runsFor(f, B, { project: proj });
});

test('several active cards: the capture carries the card of the worktree', LINUX, async (t) => {
  const f = fixture(t, { cards: held() });
  onBranch(f.proj, `a1/${B}`);
  const seen = [];
  f.broker.captures.prepare = (req) => { seen.push(req.cardId); return null; };
  await f.broker.handle('a1', f.request('capture.json', RUN));
  assert.equal(seen[0], B);
});

test('several active cards: two matches are refused and both are named', LINUX, async (t) => {
  const f = fixture(t, { cards: held({ [A]: { branch: 'a1/shared' }, [C]: { resolvedBranch: 'a1/shared' } }) });
  onBranch(f.proj, 'a1/shared');
  await refused(f, new RegExp(`matches ${A} and ${C}`), /a1\/shared/, /add "cardId"/);
});

test('several active cards: no match is refused and the branch is named', LINUX, async (t) => {
  const f = fixture(t, { cards: held() });
  onBranch(f.proj, 'a1/something-else');
  await refused(f, /3 active cards/, /branch a1\/something-else/, /names none of them/, /add "cardId"/);
});

test('several active cards: a blocked card the worktree names still needs a typed cardId', LINUX, async (t) => {
  const f = fixture(t, { cards: held({ [B]: blockedCard(B) }) });
  onBranch(f.proj, `a1/${B}`);
  await refused(f, new RegExp(`your card ${B} is blocked: pass cardId`));
});
