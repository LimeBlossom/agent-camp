'use strict';

// report_card_done on camp-propose: a session outside the hive reports that it finished the work a card
// covers. Main closes the card only on Lime's approval and only when nobody in the hive holds it;
// every other report goes to the Boss to review. The tool itself never writes tasks.json.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { OUTSIDE_DONE_DIR, writeOutsideDone, applyOutsideDone, reviewReason, outsideDoneReviewMail, outsideDoneRejectionMail } = loadTs('src/main/outsideDone.ts');
const { RELAY_VIA } = loadTs('src/main/askRelay.ts');
const { PROPOSE_MCP_TOOLS, handleProposeMcpCall } = loadTs('src/main/cardProposals.ts');

const REPORT = 'Rebuilt the gauntlet art, GT 6e30841d0, strip contract tests 13 OK.';
const APPROVAL = 'Looks good';
const SOURCE = '/media/vault';
const BOSS = 'god';
const IDLE = 'snip-idle';

function cards() {
  return [
    { id: IDLE, title: 'Gauntlet art', project: 'Studio', status: 'todo', assignee: BOSS, backloggedAt: '2026-12-07T16:50:11.652Z' },
    { id: 'unassigned', title: 'Nobody has it', project: 'WWR', status: 'todo' },
    { id: 'worker-todo', title: 'A worker was started on it', project: 'WWR', status: 'todo', assignee: 'charmander-mv1d931e' },
    { id: 'worker-doing', title: 'In progress', project: 'WWR', status: 'doing', assignee: BOSS },
    { id: 'has-branch', title: 'Has a branch', project: 'WWR', status: 'todo', assignee: BOSS, branch: 'charmander/has-branch' },
    { id: 'in-review', title: 'In review', project: 'WWR', status: 'todo', review: { requestedAt: '2026-12-19T00:00:00.000Z' } },
    { id: 'open-ask', title: 'Waiting on Lime', project: 'WWR', status: 'todo', humanQA: [{ q: 'Ship it?', askedAt: '2026-12-19T00:00:00.000Z' }] },
    { id: 'pool-card', title: 'In the pool', project: 'WWR', status: 'todo', assignment: 'pool' },
    { id: 'ruling', title: 'A ruling', project: 'Rulings', status: 'todo', assignee: BOSS },
    { id: 'closed', title: 'Closed already', project: 'WWR', status: 'done', result: 'earlier' },
    { id: 'former-branch', title: 'Taken over from a worker', project: 'WWR', status: 'todo', assignee: BOSS, priorBranches: ['bulbasaur/former-branch'] }
  ];
}

function tmpHive(tasks = cards()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-outside-done-'));
  const hiveRoot = path.join(dir, 'hive');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks }));
  return { dir, hiveRoot };
}

const ledgerText = (hiveRoot) => fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8');
const readTasks = (hiveRoot) => JSON.parse(ledgerText(hiveRoot));
const card = (hiveRoot, id) => readTasks(hiveRoot).tasks.find((t) => t.id === id);
const queued = (hiveRoot, sub = '') => {
  const d = path.join(hiveRoot, OUTSIDE_DONE_DIR, sub);
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.json')) : [];
};
const call = (hiveRoot, args) => handleProposeMcpCall('report_card_done', args, { hiveRoot, cwd: SOURCE });

/** A harness stand-in that applies patches to the temp tasks.json, as HiveManager.patchTask does. */
function harness(hiveRoot) {
  const calls = { patches: [], logs: [], reviews: [], rejected: [] };
  return {
    calls,
    deps: {
      tasks: () => readTasks(hiveRoot),
      patchTask: (id, patch) => {
        calls.patches.push({ id, patch });
        const ledger = readTasks(hiveRoot);
        const i = ledger.tasks.findIndex((t) => t.id === id);
        if (i < 0) return false;
        ledger.tasks[i] = { ...ledger.tasks[i], ...patch, id };
        fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify(ledger));
        return true;
      },
      log: (entry) => calls.logs.push(entry),
      isBoss: (id) => id === BOSS,
      review: (report, why) => calls.reviews.push({ report, why }),
      reject: (report, reason) => calls.rejected.push({ report, reason })
    }
  };
}

test('report_card_done is a camp-propose tool that needs cardId and result, with limeApproval optional', () => {
  const tool = PROPOSE_MCP_TOOLS.find((t) => t.name === 'report_card_done');
  assert.ok(tool, 'report_card_done is listed');
  assert.deepEqual([...tool.inputSchema.required].sort(), ['cardId', 'result']);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['cardId', 'limeApproval', 'result']);
  assert.match(tool.description, /Boss/);
});

test('report_card_done refuses an unknown card, a done card, a Rulings card and a missing field, and queues nothing', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const before = ledgerText(hiveRoot);
    for (const [args, expect] of [
      [{ cardId: 'nope', result: REPORT }, /unknown card/i],
      [{ cardId: 'closed', result: REPORT }, /already done/i],
      [{ cardId: 'ruling', result: REPORT, limeApproval: APPROVAL }, /close_ruling/],
      [{ cardId: IDLE, result: '  ' }, /result is required/i],
      [{ result: REPORT }, /cardId is required/i]
    ]) {
      const r = call(hiveRoot, args);
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(r.content[0].text, expect);
    }
    assert.deepEqual(queued(hiveRoot), []);
    assert.equal(ledgerText(hiveRoot), before, 'tasks.json is never written by the tool');
  } finally { rmTree(dir); }
});

test('report_card_done queues the report with its source and says which way it will go, leaving tasks.json alone', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const before = ledgerText(hiveRoot);
    const approved = call(hiveRoot, { cardId: IDLE, result: REPORT, limeApproval: APPROVAL });
    assert.equal(approved.isError, undefined);
    assert.match(approved.content[0].text, /snip-idle \(Gauntlet art\)/);
    assert.match(approved.content[0].text, /closes the card/);
    const bare = call(hiveRoot, { cardId: 'unassigned', result: REPORT });
    assert.equal(bare.isError, undefined);
    assert.match(bare.content[0].text, /no approval from Lime/);
    assert.equal(ledgerText(hiveRoot), before);
    const files = queued(hiveRoot);
    assert.equal(files.length, 2);
    const q = JSON.parse(fs.readFileSync(path.join(hiveRoot, OUTSIDE_DONE_DIR, files[0]), 'utf8'));
    assert.deepEqual({ cardId: q.cardId, result: q.result, limeApproval: q.limeApproval, source: q.source }, { cardId: IDLE, result: REPORT, limeApproval: APPROVAL, source: SOURCE });
  } finally { rmTree(dir); }
});

test('an approved report on an idle card closes it: done, report and Lime\'s words as result, no merge, audit note and log', () => {
  for (const id of [IDLE, 'unassigned']) {
    const { dir, hiveRoot } = tmpHive();
    try {
      assert.equal(writeOutsideDone(hiveRoot, { cardId: id, result: REPORT, limeApproval: APPROVAL }, SOURCE).ok, true);
      const h = harness(hiveRoot);
      assert.equal(applyOutsideDone(hiveRoot, h.deps), 1, id);
      const c = card(hiveRoot, id);
      assert.equal(c.status, 'done');
      assert.equal(c.result, REPORT + '\nLime: ' + APPROVAL);
      assert.equal(c.merge, false);
      assert.match(c.notes, /Closed on Lime's approval by a session outside the hive \(\/media\/vault\) via report_card_done/);
      assert.deepEqual(h.calls.logs, [{ kind: 'outside-done-closed', id, via: RELAY_VIA, source: SOURCE }]);
      assert.deepEqual(h.calls.reviews, []);
      assert.deepEqual(h.calls.rejected, []);
      assert.deepEqual(queued(hiveRoot), []);
      assert.equal(queued(hiveRoot, '.done').length, 1);
    } finally { rmTree(dir); }
  }
});

test('a report without Lime\'s approval is never closed: the card gets a note and the Boss gets the report', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    writeOutsideDone(hiveRoot, { cardId: IDLE, result: REPORT }, SOURCE);
    const h = harness(hiveRoot);
    assert.equal(applyOutsideDone(hiveRoot, h.deps), 0);
    const c = card(hiveRoot, IDLE);
    assert.equal(c.status, 'todo');
    assert.equal(c.result, undefined);
    assert.match(c.notes, /Work reported done by a session outside the hive \(\/media\/vault\) via report_card_done; left for the Boss because the report carries no approval from Lime\./);
    assert.equal(h.calls.reviews.length, 1);
    assert.equal(h.calls.reviews[0].report.result, REPORT);
    assert.match(h.calls.reviews[0].why, /no approval from Lime/);
    assert.equal(h.calls.logs[0].kind, 'outside-done-review');
    assert.deepEqual(queued(hiveRoot), []);
    assert.equal(queued(hiveRoot, '.done').length, 1);
  } finally { rmTree(dir); }
});

test('an approved report on a card the hive holds goes to the Boss with the reason, and the card stays open', () => {
  for (const [id, why] of [
    ['worker-todo', /charmander-mv1d931e holds the card/],
    ['worker-doing', /the card is doing/],
    ['has-branch', /branch/],
    ['former-branch', /the card has a branch/],
    ['in-review', /in review/],
    ['open-ask', /open ASK ME/],
    ['pool-card', /worker pool/]
  ]) {
    const { dir, hiveRoot } = tmpHive();
    try {
      const status = card(hiveRoot, id).status;
      writeOutsideDone(hiveRoot, { cardId: id, result: REPORT, limeApproval: APPROVAL }, SOURCE);
      const h = harness(hiveRoot);
      assert.equal(applyOutsideDone(hiveRoot, h.deps), 0, id);
      assert.equal(card(hiveRoot, id).status, status, id);
      assert.equal(card(hiveRoot, id).merge, undefined, id);
      assert.equal(h.calls.reviews.length, 1, id);
      assert.match(h.calls.reviews[0].why, why, id);
      assert.equal(h.calls.reviews[0].report.limeApproval, APPROVAL, id);
      assert.deepEqual(queued(hiveRoot), [], id);
    } finally { rmTree(dir); }
  }
});

test('the Boss still gets a report whose note the ledger refuses, and the report is not retried', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    writeOutsideDone(hiveRoot, { cardId: 'pool-card', result: REPORT }, SOURCE);
    const h = harness(hiveRoot);
    assert.equal(applyOutsideDone(hiveRoot, { ...h.deps, patchTask: () => false }), 0);
    assert.equal(h.calls.reviews.length, 1);
    assert.deepEqual(queued(hiveRoot), []);
  } finally { rmTree(dir); }
});

test('a report whose card closed or vanished after it was queued is rejected to the Boss and changes nothing', () => {
  for (const [label, mutate, reason] of [
    ['closed', (c) => ({ ...c, status: 'done', result: 'Boss closed it' }), /already done/],
    ['removed', () => null, /no longer exists/]
  ]) {
    const { dir, hiveRoot } = tmpHive();
    try {
      writeOutsideDone(hiveRoot, { cardId: IDLE, result: REPORT, limeApproval: APPROVAL }, SOURCE);
      const ledger = readTasks(hiveRoot);
      ledger.tasks = ledger.tasks.map((t) => (t.id === IDLE ? mutate(t) : t)).filter(Boolean);
      fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify(ledger));
      const h = harness(hiveRoot);
      assert.equal(applyOutsideDone(hiveRoot, h.deps), 0, label);
      assert.deepEqual(h.calls.patches, [], label);
      assert.equal(h.calls.rejected.length, 1, label);
      assert.match(h.calls.rejected[0].reason, reason, label);
      assert.equal(queued(hiveRoot, '.failed').length, 1, label);
      assert.deepEqual(queued(hiveRoot), [], label);
    } finally { rmTree(dir); }
  }
});

test('a close the ledger refuses stays queued, so it retries', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    writeOutsideDone(hiveRoot, { cardId: IDLE, result: REPORT, limeApproval: APPROVAL }, SOURCE);
    const h = harness(hiveRoot);
    assert.equal(applyOutsideDone(hiveRoot, { ...h.deps, patchTask: () => false }), 0);
    assert.equal(queued(hiveRoot).length, 1);
    assert.deepEqual(h.calls.logs, []);
    assert.deepEqual(h.calls.reviews, []);
  } finally { rmTree(dir); }
});

test('a malformed queue file moves to .failed without touching a card', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const d = path.join(hiveRoot, OUTSIDE_DONE_DIR);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, '1-1-1.json'), '{"cardId":"snip-idle"}');
    const h = harness(hiveRoot);
    assert.equal(applyOutsideDone(hiveRoot, h.deps), 0);
    assert.deepEqual(h.calls.patches, []);
    assert.equal(queued(hiveRoot, '.failed').length, 1);
  } finally { rmTree(dir); }
});

test('the audit note joins a prior string or array note', () => {
  for (const prior of ['earlier note', ['earlier note']]) {
    const tasks = cards();
    tasks[0].notes = prior;
    const { dir, hiveRoot } = tmpHive(tasks);
    try {
      writeOutsideDone(hiveRoot, { cardId: IDLE, result: REPORT, limeApproval: APPROVAL }, SOURCE);
      const h = harness(hiveRoot);
      assert.equal(applyOutsideDone(hiveRoot, h.deps), 1);
      const n = card(hiveRoot, IDLE).notes;
      assert.equal(Array.isArray(n), Array.isArray(prior));
      const text = Array.isArray(n) ? n.join('\n') : n;
      assert.match(text, /earlier note/);
      assert.match(text, /Closed on Lime's approval/);
    } finally { rmTree(dir); }
  }
});

test('reviewReason is empty only for an approved, idle, branchless todo card', () => {
  const isBoss = (id) => id === BOSS;
  assert.equal(reviewReason(cards()[0], APPROVAL, isBoss), '');
  assert.equal(reviewReason(cards()[1], APPROVAL, isBoss), '');
  assert.match(reviewReason(cards()[0], '', isBoss), /no approval/);
  assert.match(reviewReason({ ...cards()[0], status: 'blocked' }, APPROVAL, isBoss), /blocked/);
  assert.match(reviewReason(cards()[8], APPROVAL, isBoss), /Rulings/);
  assert.match(reviewReason({ ...cards()[0], priorBranches: ['bulbasaur/x'] }, APPROVAL, isBoss), /has a branch/);
  assert.equal(reviewReason({ ...cards()[0], priorBranches: [] }, APPROVAL, isBoss), '');
});

test('the Boss mails carry the card, the source, the report and Lime\'s words', () => {
  const report = { cardId: IDLE, result: REPORT, limeApproval: APPROVAL, source: SOURCE, queuedAt: '' };
  const review = outsideDoneReviewMail(report, 'the card is doing');
  assert.match(review.subject, /snip-idle/);
  for (const part of [SOURCE, REPORT, 'Lime: ' + APPROVAL, 'the card is doing', 'nothing new to build']) assert.ok(review.body.includes(part), part);
  assert.equal(outsideDoneReviewMail({ ...report, limeApproval: '' }, 'x').body.includes('Lime:'), false);
  const rejection = outsideDoneRejectionMail(report, 'the card is already done');
  for (const part of [IDLE, SOURCE, REPORT, 'the card is already done', 'Nothing was changed']) assert.ok(rejection.body.includes(part), part);
});

test('main settles queued reports on the ask-relay tick, with the Boss check and both Boss mails wired', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainBrokers.ts'), 'utf8');
  const tick = src.slice(src.indexOf('export function askRelayTick'));
  const at = tick.indexOf('applyOutsideDone(');
  assert.ok(at > 0, 'askRelayTick calls applyOutsideDone');
  const body = tick.slice(at, at + 900);
  assert.match(body, /patchTask/);
  assert.match(body, /log:/);
  assert.match(body, /isBossActor/);
  assert.match(body, /outsideDoneReviewMail/);
  assert.match(body, /outsideDoneRejectionMail/);
  assert.equal((body.match(/to: 'boss'/g) || []).length, 2);
});

test('through the real ledger: an approved report closes a backlogged Boss card, and a worker\'s card only gains a note', () => {
  const { HiveManager } = loadTs('src/main/hive.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-outside-done-hive-'));
  const hiveRoot = path.join(dir, 'hive');
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    fs.writeFileSync(path.join(hiveRoot, 'registry.json'), JSON.stringify({ godId: BOSS, agents: { [BOSS]: { id: BOSS, name: 'Pikachu', isGod: true } } }));
    fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks: cards().map((c) => ({ dependsOn: [], createdAt: '2026-12-07T16:50:11.652Z', ...c })) }));
    const hive = new HiveManager(() => dir);
    const mails = [];
    const deps = {
      tasks: () => hive.tasks(),
      patchTask: (id, patch) => hive.patchTask(id, patch),
      log: () => {},
      isBoss: (id) => hive.isBossActor(id),
      review: (report, why) => mails.push({ id: report.cardId, why }),
      reject: (report, reason) => mails.push({ id: report.cardId, reason })
    };
    writeOutsideDone(hiveRoot, { cardId: IDLE, result: REPORT, limeApproval: APPROVAL }, SOURCE);
    writeOutsideDone(hiveRoot, { cardId: 'worker-todo', result: REPORT, limeApproval: APPROVAL }, SOURCE);
    assert.equal(applyOutsideDone(hiveRoot, deps), 1);
    const closed = hive.cardRecord(IDLE);
    assert.equal(closed.status, 'done');
    assert.equal(closed.result, REPORT + '\nLime: ' + APPROVAL);
    assert.equal(closed.merge, false);
    assert.ok(closed.doneAt, 'the ledger stamps doneAt');
    const held = hive.cardRecord('worker-todo');
    assert.equal(held.status, 'todo');
    assert.equal(held.assignee, 'charmander-mv1d931e');
    assert.match(held.notes, /left for the Boss because charmander-mv1d931e holds the card/);
    assert.deepEqual(mails, [{ id: 'worker-todo', why: 'charmander-mv1d931e holds the card' }]);
    assert.deepEqual(queued(hiveRoot), []);
  } finally { rmTree(dir); }
});
