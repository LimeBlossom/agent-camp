'use strict';

// Card 2400: a worker whose card waits on something outside it (a Camp restart, another card, a date) parks it
// with a typed waitingOn the harness accepts. A parked card is derived blocked: no todo-nudge, no stall-ladder
// nudge, not busyCards. It comes back on its own when what it waits on changes, with a note saying what changed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { computeWaitingOn, cardColumn } = loadTs('src/shared/waitingOn.ts');
const { openCards } = loadTs('src/shared/openCards.ts');
const { dormantWakeReason } = loadTs('src/shared/dormantWake.ts');
const { planPoolClaim, diagnosePoolNoProposal } = loadTs('src/main/poolAssignment.ts');
const { noProgressPendingWork } = loadTs('src/main/quotaWatch.ts');
const { TodoNudger, waitingCardLine, cardStartRefusal, todoNudgeText } = loadTs('src/main/todoNudge.ts');
const WAITING_CARD_LINE = waitingCardLine('claude-repl');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-08T08:00:00.000Z';
const LATER = '2026-12-09T08:00:00.000Z';
const W = 'bulba';
const PROJECT = 'PokeCamp';
const card = (id, extra = {}) => ({
  id, title: `T ${id}`, status: 'todo', assignee: W, project: PROJECT, priority: 'high', kind: 'code',
  dependsOn: [], createdAt: '2026-12-07T00:00:00.000Z', ...extra
});
const asWorker = (tasks, body, now = NOW) => planTaskMessage({ act: 'task-patch', body, sender: W, isBoss: false, tasks, now });
const asBoss = (tasks, body, now = NOW) => planTaskMessage({ act: 'task-patch', body, sender: 'god', isBoss: true, tasks, now, poolWorkers: 3 });
/** The ledger after the harness applies a plan: the patch folds in, an undefined field is removed. */
const applied = (tasks, plan) => tasks.map((t) => t.id !== plan.id ? t
  : Object.fromEntries(Object.entries({ ...t, ...plan.patch }).filter(([, v]) => v !== undefined)));
const park = (tasks, id, waitingOn, now = NOW) => {
  const plan = asWorker(tasks, { id, waitingOn }, now);
  assert.equal(plan.ok, true, `park ${JSON.stringify(waitingOn)} refused: ${plan.reason}`);
  return applied(tasks, plan);
};
const kinds = (c, tasks) => computeWaitingOn(c, tasks).map((w) => w.kind);
const byId = (tasks, id) => tasks.find((t) => t.id === id);

test('a worker parks a todo card on a Camp restart: accepted, derived blocked, out of its open set', () => {
  const ledger = park([card('live-check'), card('other')], 'live-check', { kind: 'restart', why: 'needs build 9bf95ba76 running' });
  const c = byId(ledger, 'live-check');
  assert.deepEqual(kinds(c, ledger), ['restart']);
  assert.equal(cardColumn(c, ledger), 'blocked');
  assert.deepEqual(openCards(W, ledger).map((x) => x.id), ['other']);
});

test('a worker parks on another card until it is done, and on a date until it passes', () => {
  let ledger = [card('a'), card('b'), card('gate', { assignee: 'someone-else' })];
  ledger = park(ledger, 'a', { kind: 'card', id: 'gate' });
  ledger = park(ledger, 'b', { kind: 'date', until: '2026-12-08T20:00:00.000Z' });
  assert.deepEqual(computeWaitingOn(byId(ledger, 'a'), ledger).filter((w) => w.kind === 'card'), [{ kind: 'card', id: 'gate' }]);
  assert.deepEqual(computeWaitingOn(byId(ledger, 'b'), ledger).filter((w) => w.kind === 'date').map((w) => w.until), ['2026-12-08T20:00:00.000Z']);
  assert.deepEqual(openCards(W, ledger), []);
  // The card wait is derived from the ledger: once the named card is done the wait is gone.
  const gateDone = ledger.map((t) => t.id === 'gate' ? { ...t, status: 'done' } : t);
  assert.deepEqual(kinds(byId(gateDone, 'a'), gateDone), []);
});

test('parking a doing card moves it out of doing, so it cannot hold the restart onto the next card', () => {
  const plan = asWorker([card('a', { status: 'doing' })], { id: 'a', waitingOn: { kind: 'restart', why: 'live check' } });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.patch.status, 'todo');
});

test('a park the harness cannot hold is refused with a reason naming the waitingOn form', () => {
  const ledger = [card('a'), card('fin', { status: 'done' })];
  for (const waitingOn of [
    { kind: 'nap' },
    'restart',
    { kind: 'card' },
    { kind: 'card', id: 'no-such-card' },
    { kind: 'card', id: 'a' },
    { kind: 'card', id: 'fin' },
    { kind: 'date', until: 'next tuesday' },
    { kind: 'date', until: '2026-12-09T15:00:00' },
    { kind: 'date', until: '2026-12-09 15:00' },
    { kind: 'date', until: '2026-12-01T00:00:00.000Z' },
  ]) {
    const plan = asWorker(ledger, { id: 'a', waitingOn });
    assert.equal(plan.ok, false, `${JSON.stringify(waitingOn)} should be refused`);
    assert.match(plan.reason, /waitingOn/, `${JSON.stringify(waitingOn)}: ${plan.reason}`);
  }
  // The Unity wait keeps its own form and rule (a run of the sender in flight).
  assert.equal(asWorker(ledger, { id: 'a', waitingOn: 'unity' }).ok, false);
});

test('a date park with a zone is accepted, a zone-less time of day is refused naming the zone', () => {
  const ledger = [card('a')];
  for (const until of ['2026-12-09T15:00:00Z', '2026-12-09T09:00:00-06:00', '2026-12-09']) {
    assert.equal(asWorker(ledger, { id: 'a', waitingOn: { kind: 'date', until } }).ok, true, until);
  }
  const plan = asWorker(ledger, { id: 'a', waitingOn: { kind: 'date', until: '2026-12-09T15:00:00' } });
  assert.match(plan.reason, /zone/);
});

test('a worker status "blocked" is refused with a reason that says how to park instead', () => {
  const plan = asWorker([card('a')], { id: 'a', status: 'blocked' });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /waitingOn/);
  assert.match(plan.reason, /restart/);
});

test('a parked card is not busyCards: the pool hands its worker other work', () => {
  const pooled = { ...card('pool-card', { assignee: undefined, assignment: 'pool' }) };
  delete pooled.assignee;
  const ledger = park([card('mine', { assignment: 'pool' }), pooled], 'mine', { kind: 'restart', why: 'live check' });
  const state = { workers: [{ id: W, dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: [PROJECT] }] };
  const diag = diagnosePoolNoProposal(ledger, state);
  assert.equal(diag.workers.find((w) => w.id === W).busyCards, false);
  const claim = planPoolClaim(ledger, state);
  assert.deepEqual(claim && [claim.cardId, claim.assignee], ['pool-card', W]);
});

test('a parked card triggers no todo-nudge at the worker\'s Stop', () => {
  const ledger = park([card('a'), card('b')], 'a', { kind: 'restart', why: 'x' });
  const parked = park(ledger, 'b', { kind: 'card', id: 'a' });
  const nudges = [];
  const pending = [];
  const nudger = new TodoNudger({
    facts: (id) => ({ eligible: true, hasMail: false, cards: openCards(id, parked) }),
    nudge: (id, cards) => { nudges.push(cards.map((c) => c.id)); return true; },
    ignored: () => {},
    scheduler: { set: (fn) => { pending.push(fn); return pending.length; }, clear: () => {} },
  });
  nudger.noteHook(W, 'Stop');
  while (pending.length) pending.shift()();
  assert.deepEqual(nudges, []);
});

test('the stall ladder and a dormant wake count only cards the todo nudge would list', () => {
  // 12-08: the ladder nudged every 10 minutes for cards the todo nudger left out (derived waits it ignored).
  const waiting = [
    card('review', { status: 'doing', review: { head: 'abc1234', requestedAt: NOW } }),
    card('verifying', { verifying: { branch: 'b', since: NOW } }),
    card('triage', { bossTriage: { at: NOW } }),
  ];
  assert.deepEqual(openCards(W, waiting), []);
  assert.equal(noProgressPendingWork(W, waiting, []), null, 'cards waiting on Boss review, verification or triage are not stalled work');
  assert.equal(dormantWakeReason(W, waiting, []), null, 'cards waiting on Boss review, verification or triage do not wake the worker');
  const ledger = park([...waiting, card('parked')], 'parked', { kind: 'restart', why: 'x' });
  assert.equal(noProgressPendingWork(W, ledger, []), null, 'a parked card is not stalled work');
  assert.equal(dormantWakeReason(W, ledger, []), null, 'a parked card does not wake the worker');
  const withOpen = [...ledger, card('open')];
  assert.deepEqual(noProgressPendingWork(W, withOpen, []).taskIds, ['open']);
});

test('a Boss unfreeze that drops a dependsOn gate leaves a worker-parked card parked', () => {
  let ledger = [card('gate', { assignee: 'x', status: 'done' }), card('a', { dependsOn: ['gate'] })];
  ledger = park(ledger, 'a', { kind: 'restart', why: 'live check after merge' });
  const unfreeze = asBoss(ledger, { id: 'a', dependsOn: [], status: 'todo', notesAppend: 'unfrozen (Lime)' });
  assert.equal(unfreeze.ok, true, unfreeze.reason);
  ledger = applied(ledger, unfreeze);
  assert.deepEqual(kinds(byId(ledger, 'a'), ledger), ['restart']);
  assert.deepEqual(openCards(W, ledger), []);
});

test('the Boss clears a worker park only by saying what changed', () => {
  const ledger = park([card('a')], 'a', { kind: 'restart', why: 'live check' });
  const bare = asBoss(ledger, { id: 'a', waitingOn: null });
  assert.equal(bare.ok, false);
  assert.match(bare.reason, /notesAppend/);
  const said = asBoss(ledger, { id: 'a', waitingOn: null, notesAppend: 'Camp restarted on 9bf95ba76; run the live check' });
  assert.equal(said.ok, true, said.reason);
  const after = applied(ledger, said);
  assert.deepEqual(kinds(byId(after, 'a'), after), []);
  assert.deepEqual(openCards(W, after).map((c) => c.id), ['a']);
});

function tempHive(tasks) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-park-2400-'));
  const hiveDir = path.join(dir, 'hive');
  fs.mkdirSync(hiveDir, { recursive: true });
  fs.writeFileSync(path.join(hiveDir, 'tasks.json'), JSON.stringify({ tasks }));
  const read = () => JSON.parse(fs.readFileSync(path.join(hiveDir, 'tasks.json'), 'utf8')).tasks;
  return { dir, mgr: new HiveManager(() => dir), read };
}

test('waits release on their own: restart at the next Camp start, a date once it passes, each with a note', (t) => {
  let ledger = [card('r'), card('d'), card('keep')];
  ledger = park(ledger, 'r', { kind: 'restart', why: 'live check' });
  ledger = park(ledger, 'd', { kind: 'date', until: '2026-12-08T20:00:00.000Z' });
  ledger = park(ledger, 'keep', { kind: 'date', until: '2026-12-20T00:00:00.000Z' });
  const h = tempHive(ledger);
  t.after(() => rmTree(h.dir));

  // A beat before anything changed releases nothing.
  assert.deepEqual(h.mgr.releaseWorkerWaits({ now: '2026-12-08T09:00:00.000Z' }), []);
  // Camp starts: the restart wait is released, and its note says so.
  assert.deepEqual(h.mgr.releaseWorkerWaits({ now: '2026-12-08T09:30:00.000Z', appStart: true }), ['r']);
  let after = h.read();
  assert.deepEqual(kinds(byId(after, 'r'), after), []);
  assert.match(String(byId(after, 'r').notes), /restart/i);
  assert.deepEqual(openCards(W, after).map((c) => c.id), ['r']);
  // The date passes: only that card comes back.
  assert.deepEqual(h.mgr.releaseWorkerWaits({ now: LATER }), ['d']);
  after = h.read();
  assert.deepEqual(kinds(byId(after, 'd'), after), []);
  assert.match(String(byId(after, 'd').notes), /2026-12-08|date/i);
  assert.deepEqual(kinds(byId(after, 'keep'), after), ['date']);
});

// Card 2400 step 2: the nudges told workers to set "blocked", which taskPatch refuses from a worker.
const NUDGE_TEXTS = () => ({
  WAITING_CARD_LINE,
  todoNudgeText: todoNudgeText([card('a')], '/hive/agents/bulba/outbox'),
  residentTodoNudgeText: todoNudgeText([card('a')], '/hive/agents/bulba/outbox', { resident: true }),
  cardStartRefusal: cardStartRefusal('next', ['held']),
});

/** Every balanced {...} in the text that parses as JSON. */
function jsonObjects(text) {
  const out = [];
  for (let i = text.indexOf('{'); i !== -1; i = text.indexOf('{', i + 1)) {
    let depth = 0;
    for (let j = i; j < text.length; j++) {
      if (text[j] === '{') depth++;
      else if (text[j] === '}' && --depth === 0) {
        try { out.push(JSON.parse(text.slice(i, j + 1))); } catch { /* prose braces or a placeholder */ }
        break;
      }
    }
  }
  return out;
}

test('every status a nudge tells a worker to set is one taskPatch accepts from that worker', () => {
  const SET_STATUS = /\b(?:status(?:\s+to)?|set\s+(?:it|them|a card|the card|its status)(?:\s+to)?)\s+"([a-z]+)"/gi;
  for (const [name, text] of Object.entries(NUDGE_TEXTS())) {
    for (const m of text.matchAll(SET_STATUS)) {
      const sentence = text.slice(Math.max(text.lastIndexOf('.', m.index), text.lastIndexOf(':', m.index), 0), m.index);
      if (/\b(?:do not|don't|never|only the Boss)\b/i.test(sentence)) continue;
      const plan = asWorker([card('a')], { id: 'a', status: m[1] });
      assert.equal(plan.ok, true, `${name} tells a worker to set status "${m[1]}" (${m[0]}), which taskPatch refuses: ${plan.reason}`);
    }
  }
});

test('every patch body a nudge shows is accepted from a worker, and the waiting line shows the park form', () => {
  const ledger = [card('a'), card('gate', { assignee: 'x' })];
  let parkBodies = 0;
  for (const [name, text] of Object.entries(NUDGE_TEXTS())) {
    for (const obj of jsonObjects(text)) {
      const body = obj && typeof obj === 'object' && obj.act === 'task-patch' ? obj.body : obj;
      if (!body || typeof body !== 'object' || !('id' in body)) continue;
      const plan = asWorker(ledger, { ...body, id: 'a' });
      assert.equal(plan.ok, true, `${name} shows ${JSON.stringify(body)}, which taskPatch refuses from a worker: ${plan.reason}`);
      if (name === 'WAITING_CARD_LINE' && body.waitingOn) parkBodies++;
    }
  }
  assert.ok(parkBodies >= 1, 'WAITING_CARD_LINE shows a waitingOn patch body a worker can send');
  for (const k of ['restart', 'card', 'date']) assert.match(WAITING_CARD_LINE, new RegExp(`"${k}"`), `WAITING_CARD_LINE names the "${k}" wait`);
  assert.doesNotMatch(WAITING_CARD_LINE, /"blocked"/);
});

const stringsIn = (v) => typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(stringsIn) : [];

// Card 2400 rework (Lime 12-08): park instructions travel only in the nudge; always-loaded text gains none.
test('the park form rides in the nudge, not in the standing prompt or the tool schema', () => {
  const { coreProtocolEssentials } = loadTs('src/main/contextPack.ts');
  const CORE_PROTOCOL_ESSENTIALS = coreProtocolEssentials('claude-repl');
  const { CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
  const { startPromptText } = loadTs('src/shared/dormantWake.ts');
  const PARK_FORM = /"kind"\s*:\s*"(?:restart|card|date)"|waitingOn[^.]*\b(?:restart|date)\b/;
  assert.ok(todoNudgeText([card('a')], '/hive/agents/bulba/outbox').includes(WAITING_CARD_LINE), 'the todo nudge carries the park form');
  assert.match(WAITING_CARD_LINE, PARK_FORM);
  const standing = {
    CORE_PROTOCOL_ESSENTIALS,
    startPromptText: startPromptText({
      isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'tj', inboxDir: 'i',
      tasks: [{ id: 'a', status: 'todo', title: 'a' }], messages: []
    }),
    // Each string on its own: over the stringified array, "waitingOn" reaches a later field's "ISO date".
    CAMP_MCP_TOOLS: stringsIn(CAMP_MCP_TOOLS).join('.\n'),
  };
  for (const [name, text] of Object.entries(standing)) assert.doesNotMatch(text, PARK_FORM, name + ' carries park instructions');
  const patchCard = CAMP_MCP_TOOLS.find((t) => t.name === 'patch_card');
  const waitingOn = patchCard.inputSchema.properties.waitingOn;
  assert.equal(waitingOn.type, 'null', 'the Boss schema only lifts a park');
  assert.doesNotMatch(waitingOn.description, /restart|card|date/);
});

// Card lope3r: a date park whose time has passed no longer holds on the patch path; the worker need not wait for the next wake beat.
test('a worker starts a card whose date park has already passed, and the park is lifted with a note', () => {
  const ledger = park([card('d')], 'd', { kind: 'date', until: '2026-12-08T09:00:00.000Z' });
  const stillHeld = asWorker(ledger, { id: 'd', status: 'doing' }, '2026-12-08T08:30:00.000Z');
  assert.equal(stillHeld.ok, false, 'before the date the park still holds');
  const plan = asWorker(ledger, { id: 'd', status: 'doing' }, '2026-12-08T09:00:01.000Z');
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.patch.workerWait, undefined);
  assert.ok('workerWait' in plan.patch, 'the park is cleared in the same patch');
  assert.match(String(plan.patch.notesAppend ?? plan.patch.notes ?? ''), /date|passed/i);
  // Card lon7qy: the plan names the released date so the applier logs worker-wait-released like the beat does.
  assert.deepEqual(plan.parkReleased, { until: '2026-12-08T09:00:00.000Z' });
  const lifted = asWorker(ledger, { id: 'd', waitingOn: null, notesAppend: 'x' }, '2026-12-08T09:00:01.000Z');
  assert.equal(lifted.parkReleased, undefined, 'an explicit lift is not a date release');
});

// Card loo50x: releasing a passed-date park keeps the card's prior notes and a same-patch notesAppend alongside the release note.
test('a passed-date park release keeps prior notes and a same-patch notesAppend', () => {
  const until = '2026-12-08T09:00:00.000Z';
  const after = '2026-12-08T09:00:01.000Z';
  const ledger = park([card('d', { notes: 'earlier note' })], 'd', { kind: 'date', until });
  const bare = asWorker(ledger, { id: 'd', status: 'doing' }, after);
  assert.equal(bare.ok, true, bare.reason);
  const bareNext = byId(applied(ledger, bare), 'd');
  assert.match(bareNext.notes, /earlier note/, 'prior notes survive the release');
  assert.match(bareNext.notes, /park released/, 'the release note is added');
  assert.equal(bareNext.workerWait, undefined);

  const withAppend = asWorker(ledger, { id: 'd', status: 'doing', notesAppend: 'picking this up again' }, after);
  assert.equal(withAppend.ok, true, withAppend.reason);
  const next = byId(applied(ledger, withAppend), 'd');
  assert.match(next.notes, /earlier note/, 'prior notes survive with a same-patch notesAppend');
  assert.match(next.notes, /picking this up again/, 'the worker notesAppend survives');
  assert.match(next.notes, /park released/, 'the release note survives');
  assert.equal(next.workerWait, undefined);
});

// Card louds2: a card whose notes are a list keeps its content through a passed-date release.
test('a passed-date park release keeps list notes and does not overwrite other non-text notes', () => {
  const until = '2026-12-08T09:00:00.000Z';
  const after = '2026-12-08T09:00:01.000Z';
  const listed = park([card('e', { notes: ['first', 'second'] })], 'e', { kind: 'date', until });
  const plan = asWorker(listed, { id: 'e', status: 'doing' }, after);
  assert.equal(plan.ok, true, plan.reason);
  const next = byId(applied(listed, plan), 'e');
  assert.deepEqual(next.notes.slice(0, 2), ['first', 'second'], 'list notes survive');
  assert.match(next.notes.join('\n'), /park released/);
  assert.equal(next.workerWait, undefined);

  const odd = park([card('f', { notes: { by: 'someone' } })], 'f', { kind: 'date', until });
  const oddPlan = asWorker(odd, { id: 'f', status: 'doing' }, after);
  assert.equal(oddPlan.ok, true, oddPlan.reason);
  const oddNext = byId(applied(odd, oddPlan), 'f');
  assert.deepEqual(oddNext.notes, { by: 'someone' }, 'an object notes field is not replaced by the release note');
  assert.equal(oddNext.workerWait, undefined);
});

// Card lom41f: the beat-path release (hive.releaseWorkerWaits) appends its note to the card's existing notes, string or array.
test('the beat-path release keeps a card\'s pre-existing notes (string and array) and appends its note', (t) => {
  let ledger = [card('s', { notes: 'earlier note' }), card('a', { notes: ['first', 'second'] }), card('r', { notes: 'before restart' })];
  ledger = park(ledger, 's', { kind: 'date', until: '2026-12-08T20:00:00.000Z' });
  ledger = park(ledger, 'a', { kind: 'date', until: '2026-12-08T20:00:00.000Z' });
  ledger = park(ledger, 'r', { kind: 'restart', why: 'live check' });
  const h = tempHive(ledger);
  t.after(() => rmTree(h.dir));

  assert.deepEqual(h.mgr.releaseWorkerWaits({ now: LATER, appStart: true }).sort(), ['a', 'r', 's']);
  const after = h.read();
  const s = String(byId(after, 's').notes);
  assert.ok(s.startsWith('earlier note\n'), 'string notes stay first, release note on a new line');
  assert.match(s, /2026-12-08|date/i);
  const aNotes = byId(after, 'a').notes;
  assert.deepEqual(aNotes.slice(0, 2), ['first', 'second'], 'array notes are kept in order');
  const a = aNotes.join('\n');
  assert.match(a, /2026-12-08|date/i);
  const r = String(byId(after, 'r').notes);
  assert.ok(r.startsWith('before restart\n'));
  assert.match(r, /restart/i);
  for (const id of ['s', 'a', 'r']) assert.equal(byId(after, id).workerWait, undefined);
});

// Card louaqi: lifting a park needs a notesAppend saying what changed. It must work whatever shape the card's notes have
// (text, a list, none), since the note joins them under the one notes policy (card lorpes); a missing or empty note still refuses.
test('waitingOn null with a notesAppend lifts a park on a card whose notes are a list, and the note joins the list', () => {
  const parked = park([card('l', { notes: ['first', 'second'] })], 'l', { kind: 'restart', why: 'needs a build' });
  const plan = asWorker(parked, { id: 'l', waitingOn: null, notesAppend: 'build is running now' });
  assert.equal(plan.ok, true, plan.reason);
  const next = byId(applied(parked, plan), 'l');
  assert.equal(next.workerWait, undefined, 'the park is lifted');
  assert.deepEqual(next.notes, ['first', 'second', 'build is running now']);
});

test('waitingOn null lifts a park on text notes and on no notes too, and still refuses without a note', () => {
  for (const notes of ['earlier note', undefined]) {
    const parked = park([card('t', notes === undefined ? {} : { notes })], 't', { kind: 'restart', why: 'x' });
    const plan = asWorker(parked, { id: 't', waitingOn: null, notesAppend: 'it ran' });
    assert.equal(plan.ok, true, plan.reason);
    assert.equal(byId(applied(parked, plan), 't').workerWait, undefined);
    const bare = asWorker(parked, { id: 't', waitingOn: null });
    assert.equal(bare.ok, false);
    assert.match(bare.reason, /only with a notesAppend/);
  }
});

test('a list-shaped notesAppend in the request is refused as non-text, not accepted as a note', () => {
  const parked = park([card('r')], 'r', { kind: 'restart', why: 'x' });
  const plan = asWorker(parked, { id: 'r', waitingOn: null, notesAppend: ['a', 'b'] });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /notesAppend must be non-empty text/);
});

// Card lovvoa: the timer release (Hive.releaseWorkerWaits) writes its note through the one notes policy: list notes are kept
// as a list, text joins, and any other shape is left alone while the park is still lifted.
test('the timer release keeps list notes, joins text notes and leaves object notes untouched, lifting the park each time', (t) => {
  let ledger = [card('l', { notes: ['first', 'second'] }), card('t', { notes: 'earlier' }), card('o', { notes: { by: 'someone' } })];
  for (const id of ['l', 't', 'o']) ledger = park(ledger, id, { kind: 'restart', why: 'live check' });
  const h = tempHive(ledger);
  t.after(() => rmTree(h.dir));
  assert.deepEqual(h.mgr.releaseWorkerWaits({ now: '2026-12-08T09:30:00.000Z', appStart: true }).sort(), ['l', 'o', 't']);
  const after = h.read();
  const l = byId(after, 'l');
  assert.ok(Array.isArray(l.notes), JSON.stringify(l.notes));
  assert.deepEqual(l.notes.slice(0, 2), ['first', 'second']);
  assert.match(l.notes.at(-1), /park released: Camp restarted/);
  assert.match(byId(after, 't').notes, /^earlier\n.*park released: Camp restarted/);
  assert.deepEqual(byId(after, 'o').notes, { by: 'someone' }, 'object notes are never overwritten');
  for (const id of ['l', 't', 'o']) assert.deepEqual(kinds(byId(after, id), after), [], `${id} park is lifted`);
});
