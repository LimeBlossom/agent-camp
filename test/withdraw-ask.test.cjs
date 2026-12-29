'use strict';

// Card task-20261222055039-611: patch_card withdrawAsk (card 1002) also takes down Camp's push ask and says whether the
// card goes on, and a visual PASS its reviewer sends back withdraws the asks that show the image it passed.
require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logRows } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-23T12:00:00.000Z';
const REASON = 'The review sent the PASS behind this ask back.';
const PUSH_ANSWERS = ['Pushed', 'Leave local'];

const ask = (extra = {}) => ({ q: 'Approve the pose sheet?', askedAt: NOW, askedBy: 'boss', ...extra });
const card = (extra = {}) => ({
  id: 'c1', title: 'Pose sheet', status: 'blocked', project: 'GravityTactics', kind: 'code', assignee: 'wally', assignment: 'manual',
  priority: 'high', createdAt: NOW, dependsOn: [], humanQA: [ask()], ...extra
});

function floor(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'withdraw-ask-'));
  t.after(() => rmTree(home));
  const hiveDir = path.join(home, 'hive');
  const agents = {
    boss: { id: 'boss', name: 'Boss', role: 'orchestrator (boss)', isGod: true },
    wally: { id: 'wally', name: 'Wally', role: 'Software Developer' },
    rowlet: { id: 'rowlet', name: 'Rowlet', role: 'Code Reviewer' },
    snivy: { id: 'snivy', name: 'Snivy', role: 'Visual Reviewer' },
    pichu: { id: 'pichu', name: 'Pichu', role: 'dispatcher (boss lane)', isDispatcher: true }
  };
  for (const id of Object.keys(agents)) {
    for (const dir of ['inbox', 'outbox/.sent', 'outbox/.receipts']) fs.mkdirSync(path.join(hiveDir, 'agents', id, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(hiveDir, 'registry.json'), JSON.stringify({ godId: 'boss', agents }));
  const ledgerPath = path.join(hiveDir, 'tasks.json');
  fs.writeFileSync(ledgerPath, JSON.stringify({ tasks: cards }));
  const hive = new HiveManager(() => home);
  const started = [];
  hive.setLiveAgentSource(() => ['wally']);
  hive.setFreshStartHook((agentId, cardId) => started.push(`${agentId}:${cardId}`));
  const read = (id = 'c1') => JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).tasks.find((c) => c.id === id);
  let receipts = 0;
  const patchCard = (body) => {
    const receiptId = `rcpt-${++receipts}`;
    const outbox = path.join(hiveDir, 'agents', 'boss', 'outbox');
    fs.writeFileSync(path.join(outbox, `${receiptId}.json`), JSON.stringify({ to: 'harness', act: 'task-patch', receiptId, body }));
    hive.routeOnce();
    return JSON.parse(fs.readFileSync(path.join(outbox, '.receipts', `${receiptId}.json`), 'utf8'));
  };
  return { hiveDir, hive, started, read, patchCard, logRows: () => logRows(hive) };
}

const withdraw = (f, extra = {}) => f.patchCard({ id: 'c1', withdrawAsk: { reason: REASON }, ...extra });
const applied = (receipt) => assert.equal(receipt.outcome, 'applied', JSON.stringify(receipt));
const openDep = card({ id: 'dep-open', status: 'todo', assignee: 'rowlet', humanQA: [] });

test('the Boss withdraws Camp\'s push ask: closed with the reason, no answer, and the card goes on', (t) => {
  const push = ask({ q: 'Camp could not push lime/local', askedBy: 'harness', answers: PUSH_ANSWERS });
  const f = floor(t, [card({ humanQA: [push] })]);
  const receipt = withdraw(f);
  applied(receipt);
  const [entry] = f.read().humanQA;
  assert.ok(entry.dismissedAt);
  assert.ok(entry.supersededBy, 'not counted as a dismissal by Lime');
  assert.ok(entry.note.includes(REASON));
  assert.equal(entry.a, undefined);
  assert.equal(f.read().status, 'todo');
  assert.match(receipt.note, /goes on/);
  assert.deepEqual(f.started, ['wally:c1']);
  assert.deepEqual(f.hive.routeHumanAnswer('c1', push.q, 'Pushed'), { assignee: null, boss: true }, 'a late reply starts no worker');
});

test('the Dispatcher cannot withdraw an ask', () => {
  assert.notEqual(loadTs('src/shared/bossLane.ts').dispatcherEditRefusal('task-patch', { id: 'c1', withdrawAsk: { reason: REASON } }), null);
});

test('the Boss withdraws any unanswered ask Camp wrote (card 551), a worker\'s ask stays', (t) => {
  const merge = ask({ q: 'Send it to a reviewer?', askedBy: 'harness', answers: ['Yes', 'No'] });
  const f = floor(t, [card({ humanQA: [merge], review: { by: 'lime', requestedAt: '2026-12-28T00:00:00Z', asks: 1 } })]);
  applied(withdraw(f));
  assert.ok(f.read().humanQA[0].dismissedAt);
  assert.equal(f.read().review, undefined, 'the wait on Lime ends with the ask');
  const g = floor(t, [card({ humanQA: [ask({ askedBy: 'wally' })] })]);
  assert.equal(withdraw(g).outcome, 'refused');
  assert.equal(g.read().humanQA[0].dismissedAt, undefined);
});

test('an unfinished dependsOn card keeps the card waiting and its worker unstarted', (t) => {
  for (const [own, sent] of [[['dep-open'], {}], [[], { dependsOn: ['dep-open'] }]]) {
    const f = floor(t, [card({ dependsOn: own }), openDep]);
    const receipt = withdraw(f, sent);
    applied(receipt);
    assert.equal(f.read().status, 'blocked');
    assert.match(receipt.note, /waits on .*dep-open/);
    assert.deepEqual(f.started, []);
  }
});

test('another open ask keeps the card waiting on Lime, and the reply says so', (t) => {
  const f = floor(t, [card({ humanQA: [ask(), ask({ q: 'Which palette?', askedBy: 'wally' })] })]);
  const receipt = withdraw(f);
  applied(receipt);
  assert.equal(f.read().status, 'blocked');
  assert.match(receipt.note, /still waits on Lime/);
  assert.deepEqual(f.started, []);
});

function writeImage(f, rel, bytes) {
  const file = path.join(f.hiveDir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return { file, sha: crypto.createHash('sha256').update(bytes).digest('hex') };
}

/** c1 holds a PASS on an image its own ask shows; c2 shows a copy of it; c3 shows another image. */
function verdictFloor(t, extra = {}) {
  const f = floor(t, []);
  const judged = writeImage(f, 'research/c1/sheet.png', Buffer.from('judged-image'));
  const copy = writeImage(f, 'agents/boss/shots/sheet-copy.png', Buffer.from('judged-image'));
  const other = writeImage(f, 'agents/boss/shots/other.png', Buffer.from('another-image'));
  const show = (img) => ({ humanQA: [ask({ q: `Approve this?\n\n![sheet](${img.file})` })] });
  f.hive.writeTasks([
    card({
      status: 'doing', ...show(judged), ...extra,
      visualVerdict: { verdict: 'PASS', by: 'snivy', head: 'a'.repeat(40), imagePath: judged.file, imageSha256: judged.sha, at: NOW, question: 'Does the pose read?' }
    }),
    card({ id: 'c2', status: 'todo', assignee: 'rowlet', ...show(copy) }),
    card({ id: 'c3', status: 'todo', assignee: 'rowlet', ...show(other) })
  ]);
  const sendBack = (sender) => f.hive.applyRework(sender, f.hive.normalize({ to: 'wally', act: 'inform', subject: 'Rework c1', body: 'The wing clips.', rework: 'c1', escalate: false }, sender));
  const mails = () => f.hive.inbox('boss').filter((m) => /^ASK WITHDRAWN/.test(m.subject));
  return { ...f, sendBack, mails };
}

function assertWithdrawn(f) {
  for (const id of ['c1', 'c2']) {
    const entry = f.read(id).humanQA[0];
    assert.ok(entry.supersededBy, id);
    assert.equal(entry.a, undefined, id);
    assert.match(entry.note, /c1/, id);
  }
  assert.equal(f.read('c3').humanQA[0].dismissedAt, undefined, 'an ask about another image stays open');
  assert.equal(f.mails().length, 2);
  assert.equal(f.logRows().filter((r) => r.kind === 'ask-withdrawn').length, 2);
}

test('a visual reviewer\'s send-back of a PASS withdraws the asks that show its image and mails the Boss', (t) => {
  const f = verdictFloor(t);
  const out = f.sendBack('snivy');
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(f.read('c1').visualVerdict, undefined);
  assertWithdrawn(f);
  assert.ok(f.read('c2').bossTriage, 'a card that only shared the image waits for the Boss');
  assert.equal(f.read('c1').bossTriage, undefined, 'the sent-back card goes on through its rework');
});

for (const [name, verdict, extra] of [['PASS', 'PASS', {}], ['FAIL', 'FAIL', {}], ['FAIL, at the cap', 'FAIL', { sendBacks: 2 }]]) {
  test(`an ask showing an earlier passed picture is withdrawn after a later ${name} on another picture`, (t) => {
    const f = verdictFloor(t, extra);
    const first = f.read('c1').visualVerdict;
    const later = writeImage(f, 'research/c1/anim.png', Buffer.from('later-image'));
    const last = { ...first, verdict, imagePath: later.file, imageSha256: later.sha, at: new Date(Date.parse(NOW) + 1000).toISOString() };
    f.hive.writeTasks([{ ...f.read('c1'), visualVerdict: last, visualVerdicts: [first, last] }, f.read('c2'), f.read('c3')]);
    f.sendBack('snivy');
    assertWithdrawn(f);
  });
}

test('a picture whose newest verdict is FAIL keeps its asks', (t) => {
  const f = verdictFloor(t);
  const first = f.read('c1').visualVerdict;
  const last = { ...first, verdict: 'FAIL', at: new Date(Date.parse(NOW) + 1000).toISOString() };
  f.hive.writeTasks([{ ...f.read('c1'), visualVerdict: last, visualVerdicts: [first, last] }, f.read('c2'), f.read('c3')]);
  f.sendBack('snivy');
  assert.equal(f.read('c2').humanQA[0].dismissedAt, undefined);
  assert.equal(f.mails().length, 0);
});

test('the send-back that reaches the cap withdraws them too', (t) => {
  const f = verdictFloor(t, { sendBacks: 2 });
  f.sendBack('snivy');
  assert.ok(f.logRows().some((r) => r.kind === 'rework-capped'));
  assertWithdrawn(f);
});

test('a Boss, Dispatcher or code reviewer send-back leaves the other asks alone', (t) => {
  for (const [sender, extra] of [['boss', {}], ['rowlet', {}], ['rowlet', { sendBacks: 2 }], ['pichu', {}], ['pichu', { sendBacks: 2 }]]) {
    const f = verdictFloor(t, extra);
    f.sendBack(sender);
    assert.equal(f.read('c2').humanQA[0].dismissedAt, undefined, sender);
    assert.equal(f.mails().length, 0, sender);
  }
});
