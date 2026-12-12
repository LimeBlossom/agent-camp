'use strict';

/**
 * A worker's done reaches the card it worked on, by fact rather than by subject text (card 1899).
 * A headless SDK wake passes the card ids it was woken on; a PTY worker's done uses its doing card or
 * its claimed todo card; the subject match is a fallback that accepts the unique numeric suffix.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { resolveDoneCard } = loadTs('src/main/doneCard.ts');
const { doneAutoBlockPatch, AUTO_BLOCK_NOTE } = loadTs('src/main/doneAutoBlock.ts');
const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const boss = (to) => to === 'boss' || to === 'god';
const CARD = 'task-20261205084956-1864';
const OTHER = 'task-20261205090000-1900';
const claimed = (id = CARD, extra = {}) => ({ id, status: 'todo', assignee: 'w1', assignment: 'pool', claimId: `claim-${id}`, brief: 'pool release', notes: '', steps: [{ title: 'work', kind: 'code' }], ...extra });
const done1864 = {
  act: 'done', to: 'boss',
  subject: '1864 done: pool release accepts a quota-blocked owner',
  body: 'Implemented 1864 at 2bc2e9793 on squirtle/pool-release-settled.\n\nVerification: full suite green.'
};

// ---- the pure resolver: the wake's card is a fact -------------------------------------------------

test('SDK wake: a claimed todo card the wake ran on is matched and blocked, though the subject names only 1864', () => {
  assert.deepEqual(doneAutoBlockPatch('w1', done1864, [claimed()], boss, [CARD]), {
    id: CARD, notesAppend: AUTO_BLOCK_NOTE
  });
});

test('SDK wake: the resolver reports the wake as its via, not a subject match', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: 'finished' }, [claimed()], [CARD]);
  assert.equal(r.card?.id, CARD);
  assert.equal(r.via, 'wake');
});

test('SDK wake: a wake card that is no longer open (done or assigned away) is not matched', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: 'finished' }, [claimed(CARD, { status: 'done' })], [CARD]);
  assert.equal(r.card, null);
});

test('PTY worker: its claimed todo card is matched with no wake context, and blocked', () => {
  assert.deepEqual(doneAutoBlockPatch('w1', done1864, [claimed()], boss, []), {
    id: CARD, notesAppend: AUTO_BLOCK_NOTE
  });
});

test('short suffix: a subject naming only the unique numeric suffix matches the full card id', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: '1864 done' }, [claimed(), claimed(OTHER)], []);
  assert.equal(r.card?.id, CARD);
  assert.equal(r.via, 'named');
});

test('short suffix: two of the sender\'s cards share the suffix, so nothing is guessed', () => {
  const twin = 'task-20261130000000-1864';
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: '1864 done' }, [claimed(), claimed(twin)], []);
  assert.equal(r.card, null);
  assert.match(r.reason, new RegExp(CARD));
  assert.match(r.reason, new RegExp(twin));
});

test('short suffix: a longer number is not the suffix of a card', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: '18640 done' }, [claimed(), claimed(OTHER)], []);
  assert.equal(r.card, null, 'neither card is 18640, and two claimed cards are not guessed between');
});

test('no match: the reply names the sender\'s open cards', () => {
  const p = doneAutoBlockPatch('w1', { act: 'done', to: 'boss', subject: 'finished' }, [claimed(), claimed(OTHER)], boss, []);
  assert.ok(p && typeof p.unresolved === 'string');
  assert.match(p.unresolved, new RegExp(CARD));
  assert.match(p.unresolved, new RegExp(OTHER));
});

// ---- the outbox: the wake's card reaches the auto-block -----------------------------------------------

async function hiveWith(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-wake-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(tasks.map((x) => ({ title: x.id, dependsOn: [], createdAt: '2026-12-05T00:00:00Z', ...x })));
  const send = (name, msg) => fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', name), JSON.stringify(msg));
  return { hive, send };
}

test('through the outbox, an SDK wake: its todo card is parked in merge review', async (t) => {
  const { hive, send } = await hiveWith(t, [claimed()]);
  hive.setWakeCardsOf((id) => (id === 'w1' ? [CARD] : []));
  send('a-done.json', done1864);
  hive.routeOnce();
  const card = hive.tasks().tasks.find((x) => x.id === CARD);
  assert.ok(card.review);
  assert.match(card.notes, /merge review, then harness merge/);
  assert.ok(hive.logTail(100).some((e) => e.kind === 'done-auto-block' && e.id === CARD));
});

test('through the outbox, a PTY worker: its claimed todo card is parked in merge review', async (t) => {
  const { hive, send } = await hiveWith(t, [claimed()]);
  send('a-done.json', done1864);
  hive.routeOnce();
  const card = hive.tasks().tasks.find((x) => x.id === CARD);
  assert.ok(card.review);
  assert.match(card.notes, /merge review, then harness merge/);
});

test('through the outbox: an unmatched done is refused back to the worker, naming cardId and the open cards', async (t) => {
  const { hive, send } = await hiveWith(t, [claimed(), claimed(OTHER)]);
  send('a-done.json', { act: 'done', to: 'boss', subject: 'finished', body: 'sha abc' });
  hive.routeOnce();
  assert.equal(hive.inbox('god-1').length, 0, 'the Boss is not mailed');
  const back = hive.inbox('w1');
  assert.equal(back.length, 1, 'the worker is refused at once');
  assert.match(back[0].body, /cardId/);
  assert.match(back[0].body, new RegExp(CARD));
  assert.match(back[0].body, new RegExp(OTHER));
});

// ---- the scheduler: the running SDK wake exposes the cards it was woken on -----------------------

test('the scheduler reports the cards of a running SDK wake, lead first, and forgets them when it ends', async () => {
  let scheduler;
  let during;
  scheduler = new AgentSdkScheduler({
    enrolled: () => ['w1'],
    tasks: () => [claimed()],
    inbox: () => [],
    cwdOf: () => '/wt',
    prompt: () => 'wake prompt',
    wake: async () => { during = scheduler.wakeCardsOf('w1'); return { ok: true }; },
    pane: () => {},
    log: () => {},
    now: () => Date.parse('2026-12-05T01:00:00Z')
  });
  await scheduler.tick();
  assert.deepEqual(during, [CARD]);
  assert.deepEqual(scheduler.wakeCardsOf('w1'), []);
});

// ---- the auto-merge path: the same wake card reaches the merge gate (card 1899 rework) -----------------

const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { spawnSync } = require('node:child_process');
const gitIn = (...args) => {
  // Pinned dates: the test builds two repos and the merge fetches from the other one, so their root commits must
  // hash alike; with wall-clock dates they differ whenever a load stall straddles a second (card 1924).
  const pinned = { GIT_AUTHOR_DATE: '2026-12-05T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-05T00:00:00Z' };
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', env: { ...process.env, ...pinned } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const GREEN = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';
const WORK = 'squirtle/pool-release-settled';

/** A GT repo with one worker branch one commit past master, as a headless wake leaves it. */
function gtWithWorkerBranch(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-wake-gt-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'gt');
  gitIn('init', '-q', '-b', 'master', repo);
  fs.writeFileSync(path.join(repo, 'gt.txt'), 'gt');
  gitIn('-C', repo, 'add', 'gt.txt');
  gitIn('-C', repo, 'commit', '-qm', 'gt');
  gitIn('-C', repo, 'switch', '-q', '-c', WORK);
  fs.writeFileSync(path.join(repo, 'pool.txt'), 'pool');
  gitIn('-C', repo, 'add', 'pool.txt');
  gitIn('-C', repo, 'commit', '-qm', 'pool');
  gitIn('-C', repo, 'switch', '-q', 'master');
  return repo;
}

test('auto-merge: an SDK-wake done whose subject names only 1864 reaches the merge gate with the wake card', (t) => {
  const repo = gtWithWorkerBranch(t);
  const doneMsg = { act: 'done', to: 'boss', subject: '1864 done: pool release', body: `Branch ${WORK} (worktree ${repo}).\n${GREEN}` };
  const wip = { ...claimed(), project: 'WWR', branch: WORK };
  const deps = { repos: { GT: repo, HoHo: repo } };
  const roster = [{ id: 'w1', name: 'Worker' }];
  const unnamed = { ...doneMsg, subject: 'pool release finished' };
  const unclaimed = { ...wip, claimId: undefined };
  // No wake fact, no claim, no name: nothing is merged and no card is guessed (checked before any merge).
  const twin = { ...unclaimed, id: OTHER, branch: undefined };
  assert.equal(handleHarnessFfMerge('w1', unnamed, [unclaimed, twin], deps, roster), null, 'no wake fact, no claim, no name, two open cards: the merge path does not guess the card');
  // The wake fact alone drives the gate: a fresh repo, a subject that names no card, no claim.
  const fresh = gtWithWorkerBranch(t);
  const woken = handleHarnessFfMerge('w1', unnamed, [unclaimed], { repos: { GT: fresh, HoHo: fresh } }, roster, false,
    // Card 3987: a WWR merge lands only on Camp's own suite evidence for this exact pair.
    { repo: fresh, base: gitIn('-C', fresh, 'rev-parse', 'master'), candidate: gitIn('-C', fresh, 'rev-parse', WORK), result: { ok: true, line: 'wwr gate green' } },
    false, undefined, [CARD]);
  assert.equal(woken?.ok, true, `the wake fact alone reaches the gate and merges: ${JSON.stringify(woken)}`);
  assert.equal(woken.cardId, CARD);
});
