'use strict';

/**
 * Card edits through the outbox. A card was lost at 07:15Z on 2026-10-02 to two
 * writers racing on tasks.json; agents now send a task-patch (or, the Boss, a
 * task-create) to the harness, which is the ledger's only writer and writes it
 * atomically.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { dormantWakeReason } = loadTs('src/shared/dormantWake.ts');

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-task-patch-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Creed', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'worker-2', name: 'Kevin', provider: 'antigravity', cwd: home });
  hive.writeTasks([
    { id: 'mine', title: 'Mine', assignee: 'worker-1', status: 'todo', dependsOn: [], priority: 'high', createdAt: '2026-10-02T07:00:00.000Z', notes: 'first line', slack: { channel: 'C1', thread_ts: '1.2' } },
    { id: 'theirs', title: 'Theirs', assignee: 'worker-2', status: 'todo', dependsOn: [], priority: 'low', createdAt: '2026-10-02T07:00:00.000Z' }
  ]);
  const root = path.join(home, 'hive');
  const send = (agent, msg, file = `${Math.random().toString(36).slice(2)}.json`) => {
    fs.writeFileSync(path.join(root, 'agents', agent, 'outbox', file), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  const card = (id) => hive.tasks().tasks.find((c) => c.id === id);
  const patchLog = () => hive.logTail(500).filter((e) => e.kind === 'task-patch');
  return { hive, root, send, card, patchLog };
}

test('a worker patches its own card: status set, notes appended, other fields kept', async (t) => {
  const { hive, send, card, patchLog } = await floor(t);
  assert.equal(send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'mine', status: 'doing', notesAppend: 'working on it' } }), 1);
  const c = card('mine');
  assert.equal(c.status, 'doing');
  assert.equal(c.notes, 'first line\nworking on it');
  assert.equal(c.slack.thread_ts, '1.2');
  assert.equal(c.priority, 'high');
  assert.ok(c.updatedAt);
  assert.equal(card('theirs').status, 'todo');
  assert.deepEqual(patchLog().map((e) => [e.from, e.id, e.ok, e.fields]), [['worker-1', 'mine', true, ['status', 'notesAppend']]]);
  assert.equal(hive.inbox('worker-1').length, 0, 'an applied patch sends no mail');
  assert.equal(hive.inbox('god-1').length, 0, 'and is not routed as a message');
});

test('a body sent as a JSON string is applied the same way', async (t) => {
  const { send, card } = await floor(t);
  send('worker-1', { to: 'harness', act: 'task-patch', body: JSON.stringify({ id: 'mine', status: 'doing' }) });
  assert.equal(card('mine').status, 'doing');
});

test('a todo patch assigning a held card wakes the new live worker without inbox mail', async (t) => {
  const { hive, send, card } = await floor(t);
  hive.addTask({ id: 'held', title: 'Held for the Boss', status: 'blocked', dependsOn: [], assignee: 'god-1' });
  hive.setLiveAgentSource(() => ['god-1', 'worker-1']);
  const fresh = [];
  hive.setFreshStartHook((id, cardId) => fresh.push([id, cardId]));
  const patch = { to: 'harness', act: 'task-patch', body: { id: 'held', status: 'todo', assignee: 'worker-1' } };

  send('god-1', patch);
  assert.equal(card('held').status, 'todo');
  assert.equal(card('held').assignee, 'worker-1');
  assert.deepEqual(fresh, [['worker-1', 'held']]);
  assert.deepEqual(hive.inbox('worker-1'), []);

  send('god-1', patch);
  assert.deepEqual(fresh, [['worker-1', 'held']], 'repeating the patch does not restart the worker again');
});

test('a todo patch assigning an unassigned todo card starts the live assignee', async (t) => {
  const { hive, send, card } = await floor(t);
  hive.addTask({ id: 'unassigned', title: 'Unassigned work', status: 'todo', dependsOn: [] });
  hive.setLiveAgentSource(() => ['worker-1']);
  const fresh = [];
  hive.setFreshStartHook((id, cardId) => fresh.push([id, cardId]));

  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'unassigned', status: 'todo', assignee: 'worker-1' } });
  assert.equal(card('unassigned').assignee, 'worker-1');
  assert.deepEqual(fresh, [['worker-1', 'unassigned']]);
});

test('todo patches in one batch start only the final assignee after the ledger is saved', async (t) => {
  const { hive, root, send } = await floor(t);
  hive.addTask({ id: 'held', title: 'Held for the Boss', status: 'blocked', dependsOn: [] });
  hive.setLiveAgentSource(() => ['worker-1', 'worker-2']);
  const fresh = [];
  hive.setFreshStartHook((id, cardId) => {
    const { tasks } = JSON.parse(fs.readFileSync(path.join(root, 'tasks.json'), 'utf8'));
    fresh.push([id, cardId, tasks.find((task) => task.id === cardId).assignee]);
  });
  const patch = (assignee) => ({ to: 'harness', act: 'task-patch', body: { id: 'held', status: 'todo', assignee } });
  fs.writeFileSync(path.join(root, 'agents', 'god-1', 'outbox', 'a.json'), JSON.stringify(patch('worker-1')));
  send('god-1', patch('worker-2'), 'b.json');

  assert.deepEqual(fresh, [['worker-2', 'held', 'worker-2']]);
});

for (const status of ['done', 'review']) {
  test(`a Boss patch from ${status} to todo leaves the card queued without an immediate fresh start`, async (t) => {
    const { hive, send, card } = await floor(t);
    hive.addTask({ id: 'reopened', title: 'Reopened work', status, dependsOn: [], assignee: 'worker-1' });
    hive.setLiveAgentSource(() => ['worker-1']);
    const fresh = [];
    hive.setFreshStartHook((id, cardId) => fresh.push([id, cardId]));

    send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'reopened', status: 'todo' } });

    assert.equal(card('reopened').status, 'todo');
    assert.deepEqual(fresh, []);
  });
}

test('a todo patch outside an outbox batch starts the effective live assignee after saving', async (t) => {
  const { hive, root } = await floor(t);
  hive.addTask({ id: 'held', title: 'Held for the Boss', status: 'blocked', dependsOn: [], assignee: 'god-1' });
  hive.addTask({ id: 'waiting', title: 'Waiting on Mine', status: 'blocked', dependsOn: ['mine'] });
  hive.setLiveAgentSource(() => ['worker-1']);
  const fresh = [];
  hive.setFreshStartHook((id, cardId) => {
    const { tasks } = JSON.parse(fs.readFileSync(path.join(root, 'tasks.json'), 'utf8'));
    const saved = tasks.find((task) => task.id === cardId);
    fresh.push([id, cardId, saved.status, saved.assignee]);
  });

  hive.applyTaskMessage('god-1', 'task-patch', { id: 'waiting', status: 'todo', assignee: 'worker-1' });
  hive.applyTaskMessage('god-1', 'task-patch', { id: 'held', status: 'todo', assignee: 'worker-1' });

  assert.deepEqual(fresh, [['worker-1', 'held', 'todo', 'worker-1']]);
});

test('a todo patch to a dormant worker leaves a wakeable card without a live restart or mail', async (t) => {
  const { hive, send } = await floor(t);
  hive.patchTask('mine', { status: 'blocked' });
  hive.addTask({ id: 'held', title: 'Held for the Boss', status: 'blocked', dependsOn: [], assignee: 'god-1' });
  hive.setLiveAgentSource(() => ['god-1']);
  const fresh = [];
  hive.setFreshStartHook((id, cardId) => fresh.push([id, cardId]));
  assert.equal(dormantWakeReason('worker-1', hive.tasks().tasks, hive.inbox('worker-1')), null);

  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'held', status: 'todo', assignee: 'worker-1' } });
  assert.deepEqual(fresh, []);
  const inbox = hive.inbox('worker-1');
  assert.deepEqual(inbox, []);
  assert.deepEqual(dormantWakeReason('worker-1', hive.tasks().tasks, inbox), { taskIds: ['held'], messageIds: [] });
});

test('a todo patch does not restart a busy live assignee or start a card with open dependencies', async (t) => {
  const { hive, send } = await floor(t);
  hive.setLiveAgentSource(() => ['worker-1', 'worker-2']);
  const fresh = [];
  hive.setFreshStartHook((id, cardId) => fresh.push([id, cardId]));
  hive.patchTask('mine', { status: 'doing' });
  hive.addTask({ id: 'next', title: 'Next card', status: 'blocked', dependsOn: [] });
  hive.addTask({ id: 'waiting', title: 'Waiting on Mine', status: 'blocked', dependsOn: ['mine'] });

  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'next', status: 'todo', assignee: 'worker-1' } });
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'waiting', status: 'todo', assignee: 'worker-2' } });
  assert.deepEqual(fresh, []);
});

test('a worker cannot patch another agent\'s card; the refusal is logged and mailed back', async (t) => {
  const { hive, send, card, patchLog } = await floor(t);
  send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'theirs', status: 'done' } });
  assert.equal(card('theirs').status, 'todo');
  const [e] = patchLog();
  assert.equal(e.ok, false);
  assert.match(e.reason, /not assigned to you/);
  const [mail] = hive.inbox('worker-1');
  assert.equal(mail.from, 'harness');
  assert.match(mail.subject, /task-patch refused for theirs: card theirs is not assigned to you/);
});

test('a bad status, an unknown card and a field a worker may not set are refused', async (t) => {
  const { send, card, patchLog } = await floor(t);
  send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'mine', status: 'finished' } });
  send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'nope', status: 'done' } });
  send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'mine', assignee: 'worker-1', status: 'done' } });
  assert.equal(card('mine').status, 'todo');
  assert.equal(card('mine').assignee, 'worker-1');
  const reasons = patchLog().map((e) => e.reason);
  assert.match(reasons[0], /status must be one of todo, doing, done/);
  assert.match(reasons[1], /no card nope/);
  assert.match(reasons[2], /not allowed: assignee/);
});

test('the Boss patches any card, appends a human ask and creates cards; a worker cannot create', async (t) => {
  const { send, card, patchLog } = await floor(t);
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'theirs', assignee: 'worker-1', humanQAAppend: { q: '**Which one?**', answers: 'yes_no' } } });
  const c = card('theirs');
  assert.equal(c.assignee, 'worker-1');
  assert.equal(c.status, 'todo');
  assert.equal(c.humanQA.length, 1);
  assert.equal(c.humanQA[0].q, '**Which one?**');
  assert.ok(c.humanQA[0].askedAt);

  send('god-1', { to: 'harness', act: 'task-create', body: { id: 'new-card', title: 'New', assignee: 'worker-2', project: 'SphereSurvivors' } });
  const n = card('new-card');
  assert.equal(n.status, 'todo');
  assert.equal(n.assignee, 'worker-2');
  assert.deepEqual(n.dependsOn, []);
  assert.ok(n.createdAt);

  send('god-1', { to: 'harness', act: 'task-create', body: { id: 'new-card', title: 'Again' } });
  send('worker-1', { to: 'harness', act: 'task-create', body: { id: 'worker-card', title: 'Mine now' } });
  assert.equal(card('new-card').title, 'New');
  assert.equal(card('worker-card'), undefined);
  const refused = patchLog().filter((e) => !e.ok).map((e) => e.reason);
  assert.match(refused[0], /already exists/);
  assert.match(refused[1], /only the Boss creates cards/);
});

test('writeTasks writes tasks.json through a temp file and a rename', async (t) => {
  const { hive, root } = await floor(t);
  const target = path.join(root, 'tasks.json');
  const renames = [];
  const direct = [];
  const origRename = fs.renameSync;
  const origWrite = fs.writeFileSync;
  fs.renameSync = (from, to) => { renames.push([String(from), String(to)]); return origRename(from, to); };
  fs.writeFileSync = (p, ...rest) => { if (String(p) === target) direct.push(p); return origWrite(p, ...rest); };
  try {
    assert.equal(hive.patchTask('mine', { status: 'doing' }), true);
  } finally {
    fs.renameSync = origRename;
    fs.writeFileSync = origWrite;
  }
  assert.deepEqual(direct, [], 'never written in place');
  const r = renames.find(([, to]) => to === target);
  assert.ok(r, 'renamed into place');
  assert.match(path.basename(r[0]), /^tasks\.json\.tmp-/);
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).tasks.find((c) => c.id === 'mine').status, 'doing');
});

test('a ledger that does not parse is never overwritten', async (t) => {
  const { hive, root, send, patchLog } = await floor(t);
  const target = path.join(root, 'tasks.json');
  fs.writeFileSync(target, '{"tasks": [{"id": "mine", "tit', 'utf8');
  assert.equal(hive.addTask({ id: 'webhook', title: 'w', status: 'todo', dependsOn: [], priority: 1, createdAt: 'x' }), false);
  send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'mine', status: 'done' } });
  assert.equal(fs.readFileSync(target, 'utf8'), '{"tasks": [{"id": "mine", "tit');
  assert.match(patchLog()[0].reason, /unreadable/);
});

test('planTaskMessage rejects a body that is not an object and a patch with nothing to change', () => {
  const base = { act: 'task-patch', sender: 'w', isBoss: false, tasks: [{ id: 'a', assignee: 'w' }], now: '2026-10-02T12:00:00.000Z' };
  assert.match(planTaskMessage({ ...base, body: 'not json' }).reason, /JSON object/);
  assert.match(planTaskMessage({ ...base, body: { id: 'a' } }).reason, /nothing to change/);
  assert.match(planTaskMessage({ ...base, body: { status: 'done' } }).reason, /card "id"/);
});

test('a burst of task-patches is one tasks.json write and, once flushed, one hive commit', async (t) => {
  const { hive, root, card } = await floor(t);
  await hive.flushCommits();
  const { spawnSync } = require('node:child_process');
  const commits = () => Number(spawnSync('git', ['rev-list', '--count', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim());
  const before = commits();
  const outbox = path.join(root, 'agents', 'worker-1', 'outbox');
  for (let i = 0; i < 20; i++) {
    fs.writeFileSync(path.join(outbox, `p${String(i).padStart(2, '0')}.json`),
      JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'mine', notesAppend: `n${i}` } }));
  }
  const target = path.join(root, 'tasks.json');
  const writes = [];
  const origRename = fs.renameSync;
  fs.renameSync = (from, to) => { if (String(to) === target) writes.push(to); return origRename(from, to); };
  try {
    assert.equal(hive.routeOnce(), 20);
  } finally {
    fs.renameSync = origRename;
  }
  assert.equal(writes.length, 1, 'tasks.json written once for the whole burst');
  assert.equal(card('mine').notes.split('\n').length, 21, 'every patch landed, in order');
  assert.ok(card('mine').notes.endsWith('n19'));
  assert.equal(commits(), before, 'routing returns before any git runs');
  await hive.flushCommits();
  assert.equal(commits(), before + 1);
});

test('hive commits coalesce: commit() never runs git itself, and a flush makes one commit of a burst', async (t) => {
  const { hive, root } = await floor(t);
  await hive.flushCommits();
  const { spawnSync } = require('node:child_process');
  const log = () => spawnSync('git', ['log', '--format=%B%x00'], { cwd: root, encoding: 'utf8' }).stdout.split('\0').map((s) => s.trim()).filter(Boolean);
  const before = log().length;
  for (let i = 0; i < 50; i++) {
    fs.writeFileSync(path.join(root, `f${i}.md`), String(i));
    hive.commit(i % 2 ? 'hive: tick' : `hive: file ${i}`);
  }
  assert.equal(log().length, before);
  await hive.flushCommits();
  const after = log();
  assert.equal(after.length, before + 1);
  assert.match(after[0], /^hive: 50 changes\n\n/);
  assert.match(after[0], /hive: tick x25/);
});

test('the card patch gate refuses a worker edit with its reason; the Boss is never gated', async (t) => {
  const { hive, send, card, patchLog } = await floor(t);
  const seen = [];
  hive.setCardPatchGate((sender, id, patch, ledger) => {
    seen.push([sender, id, patch.status, ledger.length]);
    return patch.status === 'doing' ? 'mine starts in a fresh session' : null;
  });
  send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'mine', status: 'doing' } });
  assert.equal(card('mine').status, 'todo');
  assert.match(patchLog()[0].reason, /fresh session/);
  assert.match(hive.inbox('worker-1')[0].subject, /task-patch refused for mine: mine starts in a fresh session/);
  send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'mine', notesAppend: 'note' } });
  assert.equal(card('mine').notes, 'first line\nnote');
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'mine', status: 'doing' } });
  assert.equal(card('mine').status, 'doing');
  assert.deepEqual(seen, [['worker-1', 'mine', 'doing', 2], ['worker-1', 'mine', undefined, 2]]);
});

test('worker handoff brief: end-to-end patch; a merge-wait note is only a note (card 2397)', async (t) => {
  const { hive, send, card, patchLog } = await floor(t);
  // A note saying "awaiting boss merge" is prose: accepted, no review, no brief refusal
  send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'mine', notesAppend: 'awaiting boss merge' } });
  assert.equal(card('mine').status, 'todo', 'card remains todo');
  const [noteLog] = patchLog();
  assert.equal(noteLog.ok, true);
  assert.equal(card('mine').review, undefined);
  assert.equal(hive.inbox('worker-1').length, 0);

  // Patching the brief succeeds
  send('worker-1', {
    to: 'harness',
    act: 'task-patch',
    body: { id: 'mine', brief: 'Completed feature on branch b1' }
  });
  const c = card('mine');
  assert.equal(c.review, undefined);
  assert.equal(c.brief, 'Completed feature on branch b1');

  // Appending to brief
  send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'mine', briefAppend: 'Also added test coverage' } });
  assert.equal(card('mine').brief, 'Completed feature on branch b1\nAlso added test coverage');
});

// 2026-11-25: the Boss's task-create with a retired kind was refused, and the refusal
// sat in its inbox as passive inform mail for 28 minutes with no card on the board.
test('a refused Boss task-create or task-patch is mail that wakes the Boss at once', async (t) => {
  const { BossInboxBatch } = loadTs('src/shared/bossInboxBatch.ts');
  const { hive, send, card } = await floor(t);
  const body = { id: 'balloon', title: 'Balloon capture', assignee: 'worker-1', kind: 'visual' };
  send('god-1', { to: 'harness', act: 'task-create', body });
  assert.equal(card('balloon'), undefined, 'kind validation still refuses the card');
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'nope', status: 'done' } });
  const inbox = hive.inbox('god-1');
  assert.equal(inbox.length, 2);
  for (const m of inbox) {
    assert.equal(m.from, 'harness');
    assert.equal(m.wake, true);
    assert.deepEqual(new BossInboxBatch().inspect([m], 0), { due: true, ids: [m.id] });
  }
  const create = inbox.find((m) => /task-create refused for balloon: kind must be one of/.test(m.subject));
  assert.ok(create);
  assert.match(create.body, /resend with a corrected field/i);
  assert.match(create.body, /"to":"harness","act":"task-create"/);
  const resend = JSON.parse(create.body.slice(create.body.indexOf('{"to":"harness"')));
  assert.deepEqual(resend, { to: 'harness', act: 'task-create', body }, 'the refused edit is in the mail, ready to fix and resend');
});

test('a refused edit sent as a JSON string comes back as the same resendable message', async (t) => {
  const { hive, send } = await floor(t);
  send('worker-1', { to: 'harness', act: 'task-patch', body: JSON.stringify({ id: 'mine', status: 'finished' }) });
  const [m] = hive.inbox('worker-1');
  assert.deepEqual(JSON.parse(m.body.slice(m.body.indexOf('{"to":"harness"'))), { to: 'harness', act: 'task-patch', body: { id: 'mine', status: 'finished' } });
});

test('an agent cannot mark its own mail wake to jump the Boss batch', async (t) => {
  const { BossInboxBatch } = loadTs('src/shared/bossInboxBatch.ts');
  const { hive, send } = await floor(t);
  send('worker-1', { to: 'boss', act: 'inform', subject: 'fyi', body: 'x', wake: true, from: 'harness' });
  const [m] = hive.inbox('god-1');
  assert.equal(m.wake, undefined);
  assert.equal(new BossInboxBatch().inspect([m], 0).due, false);
});

test('the no-progress alert about the Boss itself wakes the Boss; one about a worker stays passive', async (t) => {
  const { BossInboxBatch } = loadTs('src/shared/bossInboxBatch.ts');
  const { noProgressMail, noProgressPendingWork } = loadTs('src/main/quotaWatch.ts');
  const { hive } = await floor(t);
  const detail = { reason: 'no model activity', quotaBlocked: false, switchPending: false,
    pending: { taskIds: ['hive-card-sweep-2026-W49'], messageIds: ['ask-42'] } };
  hive.send(noProgressMail({ id: 'worker-1', name: 'Creed', isGod: false }, detail), 'harness');
  // Card 2396: a worker's stall is the stall ladder's; the Boss reads it as a digest line, never in its inbox.
  assert.equal(hive.inbox('god-1').length, 0);
  const [aboutWorker] = filedDigest(hive, 'god-1');
  assert.match(aboutWorker.subject, /^No model progress: Creed$/);
  assert.match(aboutWorker.body, /Pending: card hive-card-sweep-2026-W49; message ask-42\./);
  assert.equal(new BossInboxBatch().inspect([aboutWorker], 0).due, false);
  hive.send(noProgressMail({ id: 'god-1', name: 'Michael', isGod: true }, detail), 'harness');
  const inbox = hive.inbox('god-1');
  const aboutBoss = inbox.find((m) => m.subject === 'No model progress: Michael');
  assert.equal(aboutBoss.wake, true);
  assert.match(aboutBoss.body, /your own inbox/i);
  assert.match(aboutBoss.body, /Pending: card hive-card-sweep-2026-W49; message ask-42\./);
  assert.equal(new BossInboxBatch().inspect(inbox, 0).due, true);

  assert.equal(noProgressPendingWork('god-1', [], inbox), null);
  assert.deepEqual(noProgressPendingWork(
    'god-1',
    [{ id: 'hive-card-sweep-2026-W49', assignee: 'god-1', status: 'todo' }],
    [...inbox, { id: 'ask-42', from: 'worker-1', act: 'request', subject: 'Please review' }]
  ), { taskIds: ['hive-card-sweep-2026-W49'], messageIds: ['ask-42'] });
});

test('a burst whose only changes are tracked files the commit never stages is not a failed commit', async (t) => {
  const { hive, root } = await floor(t);
  await hive.flushCommits();
  const { spawnSync } = require('node:child_process');
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: root, encoding: 'utf8' });
  const legacy = path.join('agents', 'worker-1', 'legacy-skill.md');
  fs.writeFileSync(path.join(root, legacy), 'v1');
  assert.equal(git('add', '-f', '--', legacy).status, 0);
  assert.equal(git('commit', '-q', '-m', 'seed a tracked workspace file').status, 0);
  const head = git('rev-parse', 'HEAD').stdout.trim();
  fs.rmSync(path.join(root, legacy));
  hive.commit('hive: tick');
  await hive.flushCommits();
  assert.equal(git('rev-parse', 'HEAD').stdout.trim(), head, 'nothing was staged, so no commit');
  const health = hive.commitMonitor.snapshot();
  assert.equal(health.failures, 0, `counted as a failure: ${health.lastError}`);
  assert.notEqual(health.lastOkAt, null);
});

// Card lon7qy: a worker's doing patch that lifts a passed date park logs worker-wait-released, like the wake beat does.
test('a doing patch past a date park logs worker-wait-released with the date', async (t) => {
  const { hive, send, card } = await floor(t);
  const until = new Date(Date.now() - 60000).toISOString();
  // Card 3523: a park releases the assignee, except on a small batch sharing one claim; the batch keeps the card on worker-1.
  const batch = { assignee: 'worker-1', assignment: 'pool', claimId: 'claim-b', status: 'todo', dependsOn: [], priority: 'high', createdAt: '2026-10-02T07:00:00.000Z', project: 'PokeCamp' };
  hive.writeTasks([{ ...batch, id: 'mine', title: 'Mine', workerWait: { kind: 'date', until } }, { ...batch, id: 'mate', title: 'Mate' }]);
  send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'mine', status: 'doing' } });
  assert.equal(card('mine').status, 'doing');
  assert.equal(card('mine').workerWait, undefined);
  await hive.flushWrites();
  const rows = hive.logTail(500).filter((e) => e.kind === 'worker-wait-released');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].cards, ['mine']);
  assert.equal(rows[0].until, until);
  assert.equal(rows[0].appStart, false);
});
