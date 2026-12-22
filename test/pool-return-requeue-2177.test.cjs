'use strict';

/**
 * Card task-20261207042757-2177:
 * A pool card that returns to todo goes back to the pool when its assignee isn't free.
 *
 * Contract for the implementer:
 *   - One rule (card.assignment === 'pool'):
 *     1. When a pool card returns to todo (rework, merge-review send-back, Boss task-patch
 *        to todo, Lime answer, or an existing heldAnswer) and its assignee is not free to
 *        start it now (busy on another doing card, onHold, quota-held, or paused), the
 *        harness re-queues it to the pool: status 'todo', assignee cleared ('' or undefined),
 *        claimId / claimedAt / claimStartedAt / heldAnswer cleared, and the send-back or
 *        answer text kept in card.notes so the next claimer's fresh session gets it.
 *     2. A doing pool card whose owner goes onHold / quota-held / paused is released the
 *        same way (keeping its branch; the next claimer gets priorAssigneeLine).
 *     3. Manual (pinned) cards and role-only agents keep today's behaviour.
 *     4. No double delivery: one claim wins atomically; no HUMAN ANSWER or rework mail
 *        goes to the old assignee after release.
 *   - Minimal HiveManager seams for runtime availability (index.ts wires these from
 *     limitHeld / control.snapshot().paused / halted and runs reclaim at the top of
 *     runPoolPass before the empty-queue early return):
 *     - hive.setPoolWorkerUnavailableSource(cb: ((id: string) => boolean) | null)
 *       Returns true when worker `id` is quota-held, paused, or otherwise unavailable.
 *       HiveManager also checks registry `agent.onHold` directly.
 *     - hive.reclaimUnavailablePoolCards(): string[]
 *       Releases eligible pool cards whose assignee is unavailable (doing cards of
 *       onHold/quota-held/paused owners; todo/heldAnswer pool cards of busy or
 *       unavailable assignees), returning the released card ids.
 *     - hive.setAgentHold(id, true) releases `id`'s pool cards immediately.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { queuedPoolCard } = loadTs('src/shared/poolCard.ts');
const { ensureCardClone, priorAssigneeLine } = loadTs('src/main/cardClone.ts');
const { makePoolOwnerFence } = loadTs('src/main/poolOwnerFence.ts');

// A repo with w1's branch holding a commit, then w2 taking the branch over (card clone).
// The repo's branch is the RELEASED hive card's own branch metadata, so a release that lost
// the branch cannot pass: no branch on the card, no takeover.
async function takeOverBranch(t, releasedCard) {
  const cardId = releasedCard.id;
  assert.ok(releasedCard.branch, `released card ${cardId} lost its branch metadata`);
  const w1Branch = releasedCard.branch;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-requeue-clone-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  const scratch = path.join(tmp, 'scratch');
  const w1Own = path.join(scratch, 'w1');
  const w2Own = path.join(scratch, 'w2');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  fs.mkdirSync(w1Own, { recursive: true });
  fs.mkdirSync(w2Own, { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', w1Branch, path.join(w1Own, 'Repo-w1'), TARGET);
  commit(path.join(w1Own, 'Repo-w1'), 'wip.txt', 'progress from w1\n');
  return ensureCardClone({ repo, base: TARGET, branch: `w2/${cardId}`, cardId, dir: path.join(w2Own, 'Repo-w2'), own: w2Own, scratchRoots: [scratch] });
}

const NOW = '2026-12-07T06:00:00Z';
const PROJECT = 'PokeCamp';
const TARGET = 'lime/local';
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no extra turns' };

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

const commit = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

function poolWorker(id, extra = {}) {
  return {
    id,
    dormant: true,
    restorable: true,
    role: 'Developer',
    kinds: ['code', 'research'],
    projects: [PROJECT],
    ...extra
  };
}

function poolCard(id, extra = {}) {
  return {
    id,
    title: `Card ${id}`,
    status: 'blocked',
    dependsOn: [],
    priority: 'high',
    createdAt: NOW,
    project: PROJECT,
    kind: 'code',
    assignment: 'pool',
    assignee: 'w1',
    claimId: `claim-${id}`,
    claimedAt: NOW,
    claimStartedAt: NOW,
    startedAt: NOW,
    ...extra
  };
}

function otherDoing(assignee = 'w1', extra = {}) {
  return {
    id: 'other',
    title: 'Other active card',
    status: 'doing',
    dependsOn: [],
    priority: 'medium',
    createdAt: NOW,
    project: PROJECT,
    kind: 'code',
    assignment: 'pool',
    assignee,
    tokens: TOKENS,
    merge: false,
    ...extra
  };
}

async function setupFloor(t, { live = ['w1'], unavailable = [], tasks = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-requeue-2177-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home, role: 'Developer' });
  const state = { live: [...live], unavailable: new Set(unavailable) };
  hive.setLiveAgentSource(() => state.live);
  if (typeof hive.setPoolWorkerUnavailableSource === 'function') {
    hive.setPoolWorkerUnavailableSource((id) => state.unavailable.has(id));
  }
  const fresh = [];
  hive.setFreshStartHook((agentId, cardId, repick) => { fresh.push({ agentId, cardId, repick }); });
  hive.writeTasks(tasks);
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  const send = (agent, msg) => {
    const outDir = path.join(home, 'hive', 'agents', agent, 'outbox');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, `${Date.now()}-${Math.random().toString(36).slice(2)}.json`), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  return { home, hive, state, fresh, card, send };
}

async function readLog(hive) {
  await hive.flushWrites();
  const file = path.join(hive.root(), 'log.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

function wireOwner(hive, { paused = [], live = [] } = {}) {
  const fenced = [];
  hive.setPoolOwnerFence({ paused: (id) => paused.includes(id), fence: (id) => { fenced.push(id); const i = live.indexOf(id); if (i >= 0) live.splice(i, 1); } });
  return fenced;
}

function assertQueuedForPool(c, label) {
  assert.equal(c.status, 'todo', `${label}: status should be todo`);
  assert.ok(!c.assignee, `${label}: assignee should be cleared, got ${JSON.stringify(c.assignee)}`);
  assert.equal(c.claimId, undefined, `${label}: claimId should be cleared`);
  assert.equal(c.claimedAt, undefined, `${label}: claimedAt should be cleared`);
  assert.equal(c.claimStartedAt, undefined, `${label}: claimStartedAt should be cleared`);
  assert.equal(c.heldAnswer, undefined, `${label}: heldAnswer should be cleared`);
  assert.equal(queuedPoolCard(c), true, `${label}: card must satisfy queuedPoolCard()`);
}

test('1: rework on a pool card while assignee is busy re-queues to pool with rework text and no mail to old assignee', async (t) => {
  const { hive, card, send, fresh } = await setupFloor(t, {
    tasks: [poolCard('c-rework'), otherDoing('w1')]
  });

  send('god-1', {
    to: 'w1',
    act: 'request',
    subject: 'Fix null guard',
    body: 'Handle empty input array in parseWidget()',
    rework: 'c-rework',
    escalate: false
  });

  const c = card('c-rework');
  assertQueuedForPool(c, 'rework');
  assert.match(String(c.notes), /Fix null guard/);
  assert.match(String(c.notes), /Handle empty input array in parseWidget\(\)/);
  assert.equal(hive.inbox('w1').length, 0, 'old busy assignee must not receive rework mail after release');
  assert.equal(fresh.length, 0, 'freshStartHook must not fire for busy old assignee');

  const poolState = { workers: [poolWorker('w1', { dormant: false, live: true, idle: false }), poolWorker('w2')] };
  const proposal = planPoolClaim(hive.tasks().tasks, poolState);
  assert.ok(proposal, 'idle worker w2 should be able to claim the re-queued card');
  assert.equal(proposal.cardId, 'c-rework');
  assert.equal(proposal.assignee, 'w2');
  assert.equal(hive.claimPoolTask(proposal.card, 'w2', poolState), true);
  assert.equal(card('c-rework').assignee, 'w2');
});

test('2: merge-review send-back on a pool card while assignee is busy re-queues to pool with findings and no mail to old assignee', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-requeue-mr-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const branch = 'w1/c-mr';
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', branch, wt, TARGET);
  commit(wt, 'src/feature.txt', 'feature work\n');
  const head = git('-C', wt, 'rev-parse', 'HEAD');

  const { hive, card } = await setupFloor(t, {
    tasks: [
      poolCard('c-mr', { notes: 'awaiting boss merge', tokens: TOKENS, branch }),
      otherDoing('w1')
    ]
  });
  hive.setFfMergeDeps({ repos: { GT: path.join(tmp, 'no-gt'), HoHo: path.join(tmp, 'no-hoho'), Camp: repo } });
  hive.setApprovedMergeDeps({ scratchRoot: scratch, cleanup: () => false });
  hive.writtenAtOf = () => Date.now();
  hive.setMergeReviewer({
    reviewBranch: async () => ({
      ok: true,
      skipped: false,
      blocking: [{ text: 'missing null check in foo.ts' }],
      nonBlocking: []
    })
  });

  await hive.runPreMergeReviewAndFinish(
    'w1',
    'god-1',
    {
      id: 'm1',
      from: 'w1',
      to: 'god-1',
      act: 'done',
      subject: 'Done c-mr',
      body: `Implemented on ${branch} @ ${head.slice(0, 8)} in ${wt}.\n\n# tests 12\n# pass 12\n# fail 0`,
      timestamp: NOW,
      writtenAt: Date.now()
    },
    { repo, branch, head, target: TARGET, testLine: '# tests 12\n# pass 12\n# fail 0', cardId: 'c-mr', worktree: wt },
    hive.readLedger(),
    [{ id: 'god-1', name: 'Boss' }, { id: 'w1', name: 'Worker1' }, { id: 'w2', name: 'Worker2' }],
    false
  );

  const c = card('c-mr');
  assertQueuedForPool(c, 'merge-review send-back');
  assert.match(String(c.notes), /missing null check in foo\.ts/);
  assert.equal(c.branch, branch, 'merge-review re-queue keeps the branch for the next claimer');
  assert.equal(hive.inbox('w1').length, 0, 'old busy assignee must not receive merge-review rework mail after release');

  const poolState = { workers: [poolWorker('w1', { dormant: false, live: true, idle: false }), poolWorker('w2')] };
  const proposal = planPoolClaim(hive.tasks().tasks, poolState);
  assert.equal(proposal?.cardId, 'c-mr');
  assert.equal(proposal?.assignee, 'w2');
  assert.equal(hive.claimPoolTask(proposal.card, 'w2', poolState), true);
});

test('3: Boss task-patch returning a pool card to todo while assignee is busy re-queues to pool with notes', async (t) => {
  const { hive, card, send, fresh } = await setupFloor(t, {
    tasks: [poolCard('c-boss'), otherDoing('w1')]
  });

  send('god-1', {
    to: 'harness',
    act: 'task-patch',
    body: { id: 'c-boss', status: 'todo', notesAppend: 'Boss note: retry with updated spec' }
  });

  const c = card('c-boss');
  assertQueuedForPool(c, 'Boss todo');
  assert.match(String(c.notes), /Boss note: retry with updated spec/);
  assert.ok((await readLog(hive)).some((e) => e.kind === 'pool-requeue' && e.id === 'c-boss' && e.source === 'todo-patch'), 'startOrRequeueTodoCard logs the todo-patch re-queue');
  assert.equal(fresh.length, 0);

  const poolState = { workers: [poolWorker('w1', { dormant: false, live: true, idle: false }), poolWorker('w2')] };
  const proposal = planPoolClaim(hive.tasks().tasks, poolState);
  assert.equal(proposal?.cardId, 'c-boss');
  assert.equal(proposal?.assignee, 'w2');
  assert.equal(hive.claimPoolTask(proposal.card, 'w2', poolState), true);
});

test('4: Lime answer on a pool card while assignee is busy re-queues to pool with Q&A text and no mail to old assignee', async (t) => {
  const { hive, card, send } = await setupFloor(t, {
    tasks: [
      poolCard('c-ans', { humanQA: [{ q: 'Use cache or recompute?', a: 'Recompute each pass', answeredAt: NOW }] }),
      otherDoing('w1')
    ]
  });

  hive.routeHumanAnswer('c-ans', 'Use cache or recompute?', 'Recompute each pass');

  const c = card('c-ans');
  assertQueuedForPool(c, 'Lime answer');
  assert.match(String(c.notes), /Use cache or recompute\?/);
  assert.match(String(c.notes), /Recompute each pass/);
  assert.equal(hive.inbox('w1').length, 0, 'old busy assignee must not receive HUMAN ANSWER mail');

  const poolState = { workers: [poolWorker('w1', { dormant: false, live: true, idle: false }), poolWorker('w2')] };
  const proposal = planPoolClaim(hive.tasks().tasks, poolState);
  assert.equal(proposal?.cardId, 'c-ans');
  assert.equal(proposal?.assignee, 'w2');
  assert.equal(hive.claimPoolTask(proposal.card, 'w2', poolState), true);

  // When w1 later finishes its other card, it must NOT get a stale HUMAN ANSWER mail.
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'other', status: 'done' } });
  assert.equal(card('other').status, 'done');
  assert.equal(hive.inbox('w1').length, 0, 'no HUMAN ANSWER mail to w1 after w2 claimed the card');
});

test('5: pre-existing heldAnswer pool card is released for an idle worker with Q&A text and no double delivery', async (t) => {
  const { hive, card, send } = await setupFloor(t, {
    tasks: [
      poolCard('c-held', {
        status: 'blocked',
        heldAnswer: { for: 'w1', since: NOW },
        humanQA: [{ q: 'Which format?', a: 'JSON lines', answeredAt: NOW }]
      }),
      otherDoing('w1')
    ]
  });

  assert.equal(typeof hive.reclaimUnavailablePoolCards, 'function', 'HiveManager must expose reclaimUnavailablePoolCards()');
  const released = hive.reclaimUnavailablePoolCards();
  assert.ok(released.includes('c-held'), 'heldAnswer pool card must be released when w1 is busy');

  const c = card('c-held');
  assertQueuedForPool(c, 'heldAnswer');
  assert.match(String(c.notes), /Which format\?/);
  assert.match(String(c.notes), /JSON lines/);
  assert.equal(hive.inbox('w1').length, 0);

  const poolState = { workers: [poolWorker('w1', { dormant: false, live: true, idle: false }), poolWorker('w2')] };
  const snapshot = card('c-held');
  const proposal = planPoolClaim(hive.tasks().tasks, poolState);
  assert.equal(proposal?.cardId, 'c-held');
  assert.equal(proposal?.assignee, 'w2');
  assert.equal(hive.claimPoolTask(snapshot, 'w2', poolState), true, 'first claim wins atomically');
  assert.equal(hive.claimPoolTask(snapshot, 'w1', { workers: [poolWorker('w1')] }), false, 'second competing claim fails atomically');

  // Finishing w1's other card must not deliver HUMAN ANSWER to w1.
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'other', status: 'done' } });
  assert.equal(card('other').status, 'done');
  assert.equal(hive.inbox('w1').length, 0, 'no delayed HUMAN ANSWER mail to w1 after release');
});

/** The released card's branch becomes a real worktree held by its old owner; the next claimer's
 *  ensureCardClone must name that owner and the branch read from the released card itself. */
async function assertPriorAssigneeFromReleased(t, released, oldOwner, newOwner) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-prior-2177-')));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git('-C', repo, 'init', '-q', '-b', 'main');
  commit(repo, 'a.txt', 'one\n');
  const scratch = path.join(tmp, 'scratch');
  const oldDir = path.join(scratch, oldOwner, 'repo-Old');
  const newOwn = path.join(scratch, newOwner);
  fs.mkdirSync(path.dirname(oldDir), { recursive: true });
  fs.mkdirSync(newOwn, { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', released.branch, oldDir, 'main');
  const got = await ensureCardClone({
    repo, cardId: released.id, base: 'main', own: newOwn, scratchRoots: [scratch],
    dir: path.join(newOwn, 'repo-New'), branch: `${newOwner}/${released.id}`
  });
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.deepEqual(got.prior, { holder: oldOwner, branch: released.branch });
  const line = priorAssigneeLine(got.prior);
  assert.ok(line.includes(oldOwner) && line.includes(released.branch), line);
}

test('6: doing pool card whose owner goes quota-held, on-hold, or paused is released keeping branch and priorAssigneeLine', async (t) => {
  // 6a: quota-held / paused via unavailable source + reclaimUnavailablePoolCards
  const f1 = await setupFloor(t, {
    live: [],
    unavailable: ['w1'],
    tasks: [poolCard('c-quota', { status: 'doing', branch: 'w1/c-quota' })]
  });
  assert.equal(typeof f1.hive.reclaimUnavailablePoolCards, 'function', 'HiveManager must expose reclaimUnavailablePoolCards()');
  const rel1 = f1.hive.reclaimUnavailablePoolCards();
  assert.ok(rel1.includes('c-quota'), 'doing pool card of quota-held owner must be released');
  const cQuota = f1.card('c-quota');
  assertQueuedForPool(cQuota, 'quota-held doing');
  assert.equal(cQuota.branch, 'w1/c-quota', 'branch metadata must be preserved on release');

  await assertPriorAssigneeFromReleased(t, cQuota, 'w1', 'w2');

  const poolState1 = { workers: [poolWorker('w1', { quotaHeld: true }), poolWorker('w2')] };
  const prop1 = planPoolClaim(f1.hive.tasks().tasks, poolState1);
  assert.equal(prop1?.cardId, 'c-quota');
  assert.equal(prop1?.assignee, 'w2');

  // 6b: on-hold via hive.setAgentHold('w1', true) releases immediately
  const f2 = await setupFloor(t, {
    live: [],
    tasks: [poolCard('c-hold', { status: 'doing', branch: 'w1/c-hold' })]
  });
  const holdRes = f2.hive.setAgentHold('w1', true);
  assert.equal(holdRes.ok, true);
  const cHold = f2.card('c-hold');
  assertQueuedForPool(cHold, 'onHold doing');
  assert.equal(cHold.branch, 'w1/c-hold', 'branch metadata must be preserved on onHold release');
  await assertPriorAssigneeFromReleased(t, cHold, 'w1', 'w2');

  // 6c: taking over the branch in cardClone produces priorAssigneeLine naming w1
  const cloned = await takeOverBranch(t, cQuota);
  assert.ok('cwd' in cloned, `expected clone cwd, got ${JSON.stringify(cloned)}`);
  const line = priorAssigneeLine(cloned.prior);
  assert.match(line, /PRIOR ASSIGNEE: w1/);
  assert.match(line, /w1\/c-quota/);
});

test('7: manual (pinned) cards and role-only agents keep today\'s behaviour', async (t) => {
  const { hive, card, send } = await setupFloor(t, {
    tasks: [
      {
        id: 'c-pinned-ans',
        title: 'Pinned answer card',
        status: 'blocked',
        dependsOn: [],
        priority: 'high',
        createdAt: NOW,
        project: PROJECT,
        kind: 'code',
        assignment: 'manual',
        assignee: 'w1',
        humanQA: [{ q: 'Ship?', a: 'Use option B', answeredAt: NOW }]
      },
      {
        id: 'c-pinned-doing',
        title: 'Pinned doing card',
        status: 'doing',
        dependsOn: [],
        priority: 'high',
        createdAt: NOW,
        project: PROJECT,
        kind: 'code',
        assignment: 'manual',
        assignee: 'w1'
      },
      otherDoing('w1')
    ]
  });

  // Pinned card on Lime answer while busy stays held for w1
  hive.routeHumanAnswer('c-pinned-ans', 'Ship?', 'Use option B');
  assert.equal(card('c-pinned-ans').status, 'blocked');
  assert.equal(card('c-pinned-ans').assignee, 'w1');
  assert.equal(card('c-pinned-ans').heldAnswer?.for, 'w1');

  // Pinned card on rework while busy stays assigned to w1
  send('god-1', { to: 'w1', act: 'request', subject: 'Tweak pinned', body: 'Details', rework: 'c-pinned-ans', escalate: false });
  assert.equal(card('c-pinned-ans').assignee, 'w1');

  // Pinned doing card stays with w1 even when w1 goes onHold
  hive.setAgentHold('w1', true);
  assert.equal(card('c-pinned-doing').status, 'doing');
  assert.equal(card('c-pinned-doing').assignee, 'w1');

  // Role-only agent (Unit Test Developer) cannot claim a queued pool card
  const roleOnlyState = {
    workers: [poolWorker('ut-1', { role: 'Unit Test Developer' })]
  };
  const ut = await setupFloor(t, {
    live: [],
    unavailable: ['ut-1'],
    tasks: [poolCard('c-ut', { status: 'doing', assignment: 'manual', assignee: 'ut-1', claimId: undefined })]
  });
  assert.deepEqual(ut.hive.reclaimUnavailablePoolCards(), [], 'release path skips an unavailable role-only agent\'s non-pool card');
  assert.equal(ut.card('c-ut').assignee, 'ut-1');
  assert.equal(ut.card('c-ut').status, 'doing');
  assert.equal(planPoolClaim([poolCard('c-open', { status: 'todo', assignee: '', claimId: undefined, claimedAt: undefined, claimStartedAt: undefined })], roleOnlyState), null);
});

test('8: if the old assignee frees first, it may claim the re-queued pool card like anyone else', async (t) => {
  const { hive, card, state, send } = await setupFloor(t, {
    tasks: [
      poolCard('c-self', { humanQA: [{ q: 'Retry?', a: 'Yes, use backoff', answeredAt: NOW }] }),
      otherDoing('w1')
    ]
  });

  hive.routeHumanAnswer('c-self', 'Retry?', 'Yes, use backoff');
  assertQueuedForPool(card('c-self'), 're-queued for anyone');
  assert.equal(hive.inbox('w1').length, 0);

  // w1 finishes its other card and goes dormant/free before anyone else claims c-self
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'other', status: 'done' } });
  assert.equal(card('other').status, 'done');
  state.live = [];
  hive.setDormancy({ dormant: ['w1'], archived: [] }, { caller: 'beat:dormancy-plan', reason: 'test fixture' });

  const poolState = { workers: [poolWorker('w1')] };
  const proposal = planPoolClaim(hive.tasks().tasks, poolState);
  assert.ok(proposal, 'old assignee w1 should be able to claim the re-queued card once free');
  assert.equal(proposal.cardId, 'c-self');
  assert.equal(proposal.assignee, 'w1');
  assert.equal(hive.claimPoolTask(proposal.card, 'w1', poolState), true);
  assert.equal(card('c-self').assignee, 'w1');
  assert.match(String(card('c-self').notes), /Yes, use backoff/);
  assert.equal(hive.inbox('w1').length, 0, 'no duplicate HUMAN ANSWER mail when w1 frees up');
});

test('9: Lime answer on a pool card whose dormant assignee is onHold or quota-held re-queues instead of mailing it', async (t) => {
  const { hive, card } = await setupFloor(t, {
    live: [],
    unavailable: ['w1'],
    tasks: [
      poolCard('c-unavail', { humanQA: [{ q: 'Which branch?', a: 'Use main', answeredAt: NOW }] })
    ]
  });
  hive.setAgentHold('w1', true);

  hive.routeHumanAnswer('c-unavail', 'Which branch?', 'Use main');

  const c = card('c-unavail');
  assertQueuedForPool(c, 'unavailable assignee answer');
  assert.match(String(c.notes), /Use main/);
  assert.equal(hive.inbox('w1').length, 0, 'held/quota-held assignee must not be mailed HUMAN ANSWER');

  const poolState = { workers: [poolWorker('w1', { onHold: true, quotaHeld: true }), poolWorker('w2')] };
  const proposal = planPoolClaim(hive.tasks().tasks, poolState);
  assert.equal(proposal?.cardId, 'c-unavail');
  assert.equal(proposal?.assignee, 'w2');
});

test('10: started non-code (research) pool card can be released to the pool on todo', () => {
  const startedResearch = poolCard('c-res', { kind: 'research', status: 'blocked', startedAt: NOW, claimStartedAt: NOW });
  const result = planTaskMessage({
    act: 'task-patch',
    body: { id: 'c-res', status: 'todo', assignment: 'pool' },
    tasks: [startedResearch],
    sender: 'god-1',
    isBoss: true,
    now: NOW,
    knownAgentIds: new Set(['god-1', 'w1', 'w2']),
    bossId: 'god-1',
    poolOwnerSettled: () => true,
    headOnBranch: () => 'a'.repeat(40)
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.patch.status, 'todo');
  assert.equal(result.patch.assignee, '');
  assert.equal(result.patch.claimId, undefined);
  assert.equal(result.patch.claimStartedAt, undefined);
});


test('11: paused owner with a live session keeps its doing card; Lime merely pausing it is not a release', async (t) => {
  const f = await setupFloor(t, { live: ['w1'], unavailable: ['w1'], tasks: [poolCard('c-pause', { status: 'doing', branch: 'w1/c-pause' })] });
  const fenced = wireOwner(f.hive, { paused: ['w1'], live: f.state.live });
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), []);
  assert.equal(f.card('c-pause').status, 'doing');
  assert.equal(f.card('c-pause').assignee, 'w1');
  assert.equal(f.card('c-pause').claimId, 'claim-c-pause');
  assert.deepEqual(fenced, []);
});

test('12: quota-held owner with a live session is fenced, its card released, and its later done is refused', async (t) => {
  const f = await setupFloor(t, { live: ['w1'], unavailable: ['w1'], tasks: [poolCard('c-quota2', { status: 'doing', branch: 'w1/c-quota2', tokens: TOKENS, merge: false })] });
  const fenced = wireOwner(f.hive, { live: f.state.live });
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), ['c-quota2']);
  assert.deepEqual(fenced, ['w1'], 'old session is stopped in the same step');
  assertQueuedForPool(f.card('c-quota2'), 'fenced release');
  assert.equal(f.card('c-quota2').branch, 'w1/c-quota2');
  const poolState = { workers: [poolWorker('w1', { quotaHeld: true }), poolWorker('w2')] };
  const proposal = planPoolClaim(f.hive.tasks().tasks, poolState);
  assert.equal(f.hive.claimPoolTask(proposal.card, 'w2', poolState), true);
  const newClaim = f.card('c-quota2').claimId;
  assert.ok(newClaim && newClaim !== 'claim-c-quota2');
  f.send('w1', { to: 'god-1', act: 'done', subject: 'Done c-quota2', body: 'late done from the old owner' });
  f.send('w1', { to: 'harness', act: 'task-patch', body: { id: 'c-quota2', status: 'done' } });
  const after = f.card('c-quota2');
  assert.notEqual(after.status, 'done', 'old owner cannot finish a card another worker claimed');
  assert.equal(after.assignee, 'w2');
  assert.equal(after.claimId, newClaim);
});

test('13: a live held owner is fenced mid-turn, its card released, and the next claimer sees it as prior assignee', async (t) => {
  const f = await setupFloor(t, { live: ['w1'], tasks: [poolCard('c-live-hold', { status: 'doing', branch: 'w1/c-live-hold', tokens: TOKENS, merge: false })] });
  const fenced = wireOwner(f.hive, { live: f.state.live });
  const res = f.hive.setAgentHold('w1', true);
  assert.equal(res.ok, true);
  assert.deepEqual(fenced, ['w1'], 'a live owner put on hold has its session stopped: its card is released, so it must not keep working it');
  assertQueuedForPool(f.card('c-live-hold'), 'live held owner');
  assert.equal(f.card('c-live-hold').branch, 'w1/c-live-hold');
  assert.ok((await readLog(f.hive)).some((e) => e.kind === 'pool-owner-fenced' && e.id === 'w1'));
  const cloned = await takeOverBranch(t, f.card('c-live-hold'));
  assert.ok('cwd' in cloned, `expected clone cwd, got ${JSON.stringify(cloned)}`);
  assert.match(priorAssigneeLine(cloned.prior), /PRIOR ASSIGNEE: w1/);
});

test('13b: a live owner that is held but also paused keeps its card (no fence, no release)', async (t) => {
  const f = await setupFloor(t, { live: ['w1'], tasks: [poolCard('c-live-pause-hold', { status: 'doing', branch: 'w1/c-live-pause-hold' })] });
  const fenced = wireOwner(f.hive, { paused: ['w1'], live: f.state.live });
  f.hive.setAgentHold('w1', true);
  assert.deepEqual(fenced, []);
  assert.equal(f.card('c-live-pause-hold').status, 'doing');
});

test('14a: the pool-owner fence kills the owner PTY then tears it down dormant; no PTY is a no-op; a dead PTY still tears down', () => {
  const calls = [];
  const ptys = { w1: 'pty-1', w3: 'pty-3' };
  const fence = makePoolOwnerFence({
    isPaused: (id) => id === 'w9',
    ptyForAgent: (id) => ptys[id],
    kill: (p) => { calls.push(['kill', p]); if (p === 'pty-3') throw new Error('already gone'); },
    teardownDormant: (p) => calls.push(['teardown', p])
  });
  assert.equal(fence.paused('w9'), true);
  assert.equal(fence.paused('w1'), false);
  fence.fence('w1');
  fence.fence('w2');
  fence.fence('w3');
  assert.deepEqual(calls, [['kill', 'pty-1'], ['teardown', 'pty-1'], ['kill', 'pty-3'], ['teardown', 'pty-3']]);
});

test('14: index.ts wires the unavailable source, the owner fence, and reclaim at the top of the pool pass', () => {
  const src = indexSource();
  assert.match(src, /hive\.setPoolWorkerUnavailableSource\(\(id\) => limitHeld\(id\) \|\| control\.snapshot\(id\)\.paused \|\| control\.snapshot\(id\)\.halted\)/);
  assert.match(src, /hive\.setPoolOwnerFence\(makePoolOwnerFence\(\{\s*isPaused: \(id\) => control\.snapshot\(id\)\.paused \|\| control\.snapshot\(id\)\.halted,[\s\S]*?ptyManager\.kill\(ptyId(?:, \{[^}]*\})?\)[\s\S]*?teardownPty\(ptyId, \{ dormant: true, [^}]*\}\)/);
  const pass = src.slice(src.indexOf('function runPoolPass'));
  assert.ok(pass.indexOf("hive.reclaimUnavailablePoolCards()") > 0);
  assert.ok(pass.indexOf('reclaimUnavailablePoolCards') < pass.indexOf('!queued.length'));
});
