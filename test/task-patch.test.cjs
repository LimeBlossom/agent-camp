'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage, unparkPlan } = loadTs('src/main/taskPatch.ts');
const { MERGE_WAIT_NOTE } = loadTs('src/main/mergeNote.ts');

const card = (id, status, extra = {}) => ({ id, title: `T ${id}`, status, assignee: 'grookey', dependsOn: [], ...extra });
const patch = (tasks, body, closingTime, now = '2026-10-04T14:12:50Z') =>
  planTaskMessage({ act: 'task-patch', body, sender: 'god', isBoss: true, tasks, now, closingTime });

test('closing time rejects status blocked and unparkPlan clears parked markers', () => {
  const rejected = patch([card('a', 'todo')], { id: 'a', status: 'blocked' }, true);
  assert.equal(rejected.ok, false);
  const plan = unparkPlan([card('b', 'doing', { parkedFrom: 'doing', parkedAt: '2026-10-04T14:00:00Z' })]);
  assert.equal(plan[0].restored, true);
  assert.equal(plan[0].patch.parkedFrom, undefined);
  assert.equal(plan[0].patch.parkedAt, undefined);
});

test('a status change after closing time clears the parked marker', () => {
  const p = patch([card('a', 'blocked', { parkedFrom: 'todo', parkedAt: 'x' })], { id: 'a', status: 'done' }, false);
  assert.ok('parkedFrom' in p.patch && p.patch.parkedFrom === undefined);
});

test('reopening puts parked cards back to todo unless a question was asked while parked', () => {
  const plan = unparkPlan([
    card('parked', 'blocked', { parkedFrom: 'doing', parkedAt: '2026-10-04T14:00:00Z', humanQA: [{ q: 'old', a: 'answered', askedAt: '2026-10-03T10:00:00Z' }] }),
    card('open-before-park', 'blocked', { parkedFrom: 'doing', parkedAt: '2026-10-04T14:00:00Z', humanQA: [{ q: 'old', askedAt: '2026-10-03T10:00:00Z' }] }),
    card('asked', 'blocked', { parkedFrom: 'todo', parkedAt: '2026-10-04T14:00:00Z', humanQA: [{ q: 'new', askedAt: '2026-10-04T14:00:00Z' }] }),
    card('finished', 'done', { parkedFrom: 'todo', parkedAt: '2026-10-04T14:00:00Z' }),
    card('normal', 'blocked')
  ]);
  assert.deepEqual(plan.map((p) => [p.id, p.restored, p.patch.status]), [
    ['parked', true, 'todo'],
    ['open-before-park', false, undefined],
    ['asked', false, undefined],
    ['finished', false, undefined]
  ]);
  for (const p of plan) assert.ok('parkedFrom' in p.patch && p.patch.parkedFrom === undefined, 'every marker is cleared');
});

test('unpark keeps a parked card blocked when it was edited after the park (awaiting Boss merge)', () => {
  const parkNote = '2026-12-05 14:17 wrap-up parked: no live process';
  const parked = { parkedFrom: 'doing', parkedAt: '2026-12-05T14:17:00Z' };
  const plan = unparkPlan([
    card('merge', 'blocked', { ...parked, notes: `${parkNote}\nBoss 14:19Z: approved, Boss merges after restart. awaiting boss merge` }),
    card('worker', 'blocked', { ...parked, notes: `${parkNote}\n2026-12-05 14:18 awaiting boss merge` }),
    card('untouched', 'blocked', { ...parked, notes: parkNote }),
    card('noted-todo', 'blocked', { parkedFrom: 'todo', parkedAt: '2026-12-05T14:17:00Z', notes: parkNote }),
    card('from-blocked', 'blocked', { parkedFrom: 'blocked', parkedAt: '2026-12-05T14:17:00Z' })
  ]);
  assert.deepEqual(plan.map((p) => [p.id, p.restored, p.patch.status]), [
    ['merge', false, undefined],
    ['worker', false, undefined],
    ['untouched', true, 'todo'],
    ['noted-todo', true, 'todo'],
    ['from-blocked', false, undefined]
  ]);
  for (const p of plan) assert.ok('parkedFrom' in p.patch && p.patch.parkedFrom === undefined, 'every marker is cleared');
});

test('only the Boss sets a card to done; a worker gets the reason back', () => {
  const tasks = [card('a', 'doing')];
  const worker = planTaskMessage({ act: 'task-patch', body: { id: 'a', status: 'done', result: 'sha 1' }, sender: 'grookey', isBoss: false, tasks, now: 'x' });
  assert.equal(worker.ok, false);
  assert.match(worker.reason, /a worker cannot set a card to done/);
  for (const status of ['todo', 'doing']) {
    assert.equal(planTaskMessage({ act: 'task-patch', body: { id: 'a', status }, sender: 'grookey', isBoss: false, tasks, now: 'x' }).ok, true, status);
  }
  assert.equal(planTaskMessage({ act: 'task-patch', body: { id: 'a', status: 'blocked' }, sender: 'grookey', isBoss: false, tasks, now: 'x' }).ok, false);
  const boss = patch(tasks, { id: 'a', status: 'done' });
  assert.equal(boss.ok, true);
  assert.equal(boss.patch.status, 'done');
});

test('a task-create with status done lands only from the Boss', () => {
  const body = { id: 'n', title: 'N', status: 'done' };
  assert.equal(planTaskMessage({ act: 'task-create', body, sender: 'grookey', isBoss: false, tasks: [], now: 'x' }).ok, false);
  const boss = planTaskMessage({ act: 'task-create', body, sender: 'god', isBoss: true, tasks: [], now: 'x' });
  assert.equal(boss.ok, true);
  assert.equal(boss.card.status, 'done');
});

test('task-create and task-patch accept an optional short nickname (max ~20 chars, 1-3 words)', () => {
  const tasks = [card('a', 'doing')];
  // Worker may patch short nickname on own card
  const wp = planTaskMessage({ act: 'task-patch', body: { id: 'a', nickname: 'Short Nickname' }, sender: 'grookey', isBoss: false, tasks, now: 'x' });
  assert.equal(wp.ok, true);
  assert.equal(wp.patch.nickname, 'Short Nickname');

  // Boss may create card with nickname
  const cp = planTaskMessage({ act: 'task-create', body: { title: 'Long task card title here', nickname: 'Task Nick' }, sender: 'god', isBoss: true, tasks: [], now: 'x' });
  assert.equal(cp.ok, true);
  assert.equal(cp.card.nickname, 'Task Nick');

  // Clearing nickname with null
  const clr = planTaskMessage({ act: 'task-patch', body: { id: 'a', nickname: null }, sender: 'grookey', isBoss: false, tasks, now: 'x' });
  assert.equal(clr.ok, true);
  assert.ok('nickname' in clr.patch && clr.patch.nickname === undefined);

  // Rejections: non-string, > 20 chars, > 3 words
  assert.match(
    planTaskMessage({ act: 'task-patch', body: { id: 'a', nickname: 123 }, sender: 'grookey', isBoss: false, tasks, now: 'x' }).reason,
    /nickname must be text/
  );
  assert.match(
    planTaskMessage({ act: 'task-patch', body: { id: 'a', nickname: 'This nickname is far too long to fit' }, sender: 'grookey', isBoss: false, tasks, now: 'x' }).reason,
    /nickname must be at most 20 characters/
  );
  assert.match(
    planTaskMessage({ act: 'task-patch', body: { id: 'a', nickname: 'one two three four' }, sender: 'grookey', isBoss: false, tasks, now: 'x' }).reason,
    /nickname must be at most 3 words/
  );
});

test('card brief: worker may patch brief and briefAppend; Boss may create with brief', () => {
  const tasks = [card('a', 'doing')];
  // Worker patches initial brief
  const p1 = planTaskMessage({ act: 'task-patch', body: { id: 'a', brief: 'Done part 1' }, sender: 'grookey', isBoss: false, tasks, now: 'x' });
  assert.equal(p1.ok, true);
  assert.equal(p1.patch.brief, 'Done part 1');

  // Worker appends to existing brief
  const withBrief = [card('b', 'doing', { brief: 'Done part 1' })];
  const p2 = planTaskMessage({ act: 'task-patch', body: { id: 'b', briefAppend: 'Done part 2' }, sender: 'grookey', isBoss: false, tasks: withBrief, now: 'x' });
  assert.equal(p2.ok, true);
  assert.equal(p2.patch.brief, 'Done part 1\nDone part 2');

  // Boss creates with brief
  const cb = planTaskMessage({ act: 'task-create', body: { title: 'Card', brief: 'Initial brief' }, sender: 'god', isBoss: true, tasks: [], now: 'x' });
  assert.equal(cb.ok, true);
  assert.equal(cb.card.brief, 'Initial brief');

  // Status changes never clear brief
  const p3 = planTaskMessage({ act: 'task-patch', body: { id: 'b', status: 'todo' }, sender: 'grookey', isBoss: false, tasks: withBrief, now: 'x' });
  assert.equal(p3.ok, true);
  assert.equal('brief' in p3.patch, false, 'status change does not overwrite brief');

  // Rejections: non-string brief, empty briefAppend
  assert.match(
    planTaskMessage({ act: 'task-patch', body: { id: 'a', brief: 123 }, sender: 'grookey', isBoss: false, tasks, now: 'x' }).reason,
    /brief must be text/
  );
  assert.match(
    planTaskMessage({ act: 'task-patch', body: { id: 'a', briefAppend: '   ' }, sender: 'grookey', isBoss: false, tasks, now: 'x' }).reason,
    /briefAppend must be non-empty text/
  );
});

test('the done park requires a brief; Boss closing card keeps it', () => {
  const noBrief = [card('a', 'doing')];

  // The harness's done park without brief is refused
  const r1 = planTaskMessage({
    act: 'task-patch',
    body: { id: 'a', notesAppend: MERGE_WAIT_NOTE },
    sender: 'grookey',
    isBoss: false,
    tasks: noBrief,
    now: 'x',
    doneAutoBlock: true
  });
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /write the card's "brief" before sending your done/);

  // The harness's done park with brief in the same patch is accepted and sets review
  const ok1 = planTaskMessage({
    act: 'task-patch',
    body: { id: 'a', notesAppend: MERGE_WAIT_NOTE, brief: 'What was done: tested ok' },
    sender: 'grookey',
    isBoss: false,
    tasks: noBrief,
    now: 'x',
    doneAutoBlock: true
  });
  assert.equal(ok1.ok, true);
  assert.deepEqual(ok1.patch.review, { by: 'camp-route', cause: 'done-auto-block', requestedAt: 'x' });
  assert.equal(ok1.patch.brief, 'What was done: tested ok');

  // The harness's done park with existing brief on card is accepted
  const hasBrief = [card('a', 'doing', { brief: 'Already recorded' })];
  const ok2 = planTaskMessage({
    act: 'task-patch',
    body: { id: 'a', notesAppend: MERGE_WAIT_NOTE },
    sender: 'grookey',
    isBoss: false,
    tasks: hasBrief,
    now: 'x',
    doneAutoBlock: true
  });
  assert.equal(ok2.ok, true);

  // Worker appending a non-merge note without brief is accepted
  const okBlocked = planTaskMessage({
    act: 'task-patch',
    body: { id: 'a', notesAppend: 'BLOCKED: waiting on device' },
    sender: 'grookey',
    isBoss: false,
    tasks: noBrief,
    now: 'x'
  });
  assert.equal(okBlocked.ok, true);

  // Boss closing a card without a brief is accepted
  const bossClose = planTaskMessage({
    act: 'task-patch',
    body: { id: 'a', status: 'done', result: 'merged' },
    sender: 'god',
    isBoss: true,
    tasks: hasBrief,
    now: 'x'
  });
  assert.equal(bossClose.ok, true);
  assert.equal(bossClose.patch.status, 'done');
  assert.equal('brief' in bossClose.patch, false, 'existing brief is kept on card');
});

test('a worker cannot hand its tests to another implementer while its worktree has uncommitted files', () => {
  const tasks = [card('a', 'doing', { brief: 'did it' })];
  // then is derived from the sender's role (card 2172): only a tests-only writer hands off.
  const send = (senderRole, dirtyFiles) => planTaskMessage({
    act: 'task-patch', body: { id: 'a', testsReady: { branch: 'grookey/a', worktree: '/wt', head: 'abc1234', uncovered: [], then: 'handoff' } },
    sender: 'grookey', senderRole, isBoss: false, tasks, now: 'x', dirtyFiles, headOnBranch: () => 'abc1234abc1234abc1234abc1234abc1234abc12'
  });
  const refused = send('Unit Test Developer', () => ['?? Notes.md']);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /Notes\.md/);
  assert.equal(send('Unit Test Developer', () => []).ok, true, 'a clean worktree passes');
  assert.equal(send('Senior Software Developer', () => ['?? Notes.md']).ok, true, 'the implementer continues on the same branch: not gated');
});

test('a done cannot park a card in merge review while its worktree has uncommitted files', () => {
  const tasks = [card('a', 'doing', { brief: 'did it' })];
  const send = (dirtyFiles) => planTaskMessage({
    act: 'task-patch', body: { id: 'a', notesAppend: MERGE_WAIT_NOTE },
    sender: 'grookey', isBoss: false, tasks, now: 'x', dirtyFiles, doneAutoBlock: true
  });
  const refused = send(() => ['?? Assets/FeatCrystalCapture.cs.meta']);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /FeatCrystalCapture\.cs\.meta/);
  assert.equal(send(() => []).ok, true, 'a clean worktree passes');
  assert.equal(send(undefined).ok, true, 'no check injected: nothing refused');
  const boss = planTaskMessage({ act: 'task-patch', body: { id: 'a', notesAppend: MERGE_WAIT_NOTE }, sender: 'god', isBoss: true, tasks, now: 'x', dirtyFiles: () => ['x'], doneAutoBlock: true });
  assert.equal(boss.ok, true, 'the Boss is not gated');
});
