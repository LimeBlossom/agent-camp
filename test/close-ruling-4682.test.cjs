'use strict';

// Card task-20261211151240-4682: close_ruling on camp-propose lets a session outside the hive
// record Lime's answer to a Rulings card and close it, through the harness (never tasks.json).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { RULINGS_PROJECT, RULING_CLOSES_DIR, writeRulingClose, applyRulingCloses } = loadTs('src/main/rulingClose.ts');
const { RELAY_VIA } = loadTs('src/main/askRelay.ts');
const { PROPOSE_MCP_TOOLS, handleProposeMcpCall } = loadTs('src/main/cardProposals.ts');

const RULING_Q = 'May outside sessions restart Camp?';
const ANSWER = 'Yes, but only from the vault session.';

function cards() {
  return [
    {
      id: 'ruling-outside-sessions-restart-camp', title: 'Outside sessions restart Camp', project: 'Rulings', status: 'blocked', assignee: 'god',
      humanQA: [{ q: RULING_Q, askedAt: '2026-12-11T10:00:00.000Z' }]
    },
    { id: 'ruling-no-ask', title: 'A ruling with no open ask', project: 'Rulings', status: 'todo', assignee: 'god' },
    { id: 'ruling-closed', title: 'Already ruled', project: 'Rulings', status: 'done', result: 'earlier answer' },
    { id: 'camp-card', title: 'A PokeCamp card', project: 'PokeCamp', status: 'blocked', humanQA: [{ q: 'Ship it?' }] }
  ];
}

function tmpHive(tasks = cards()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-close-ruling-'));
  const hiveRoot = path.join(dir, 'hive');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks }));
  return { dir, hiveRoot };
}

const readTasks = (hiveRoot) => JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8'));
const card = (hiveRoot, id) => readTasks(hiveRoot).tasks.find((t) => t.id === id);
const queued = (hiveRoot, sub = '') => {
  const d = path.join(hiveRoot, RULING_CLOSES_DIR, sub);
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.json')) : [];
};
const call = (hiveRoot, args) => handleProposeMcpCall('close_ruling', args, { hiveRoot, cwd: '/media/vault' });

/** A harness stand-in that applies patches to the temp tasks.json, as HiveManager.patchTask does. */
function harness(hiveRoot) {
  const calls = { patches: [], logs: [], rejected: [] };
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
      reject: (close, reason) => calls.rejected.push({ close, reason })
    }
  };
}

test('close_ruling is a camp-propose tool taking cardId and answer, and it is the only tool that closes a card', () => {
  assert.equal(RULINGS_PROJECT, 'Rulings');
  const tool = PROPOSE_MCP_TOOLS.find((t) => t.name === 'close_ruling');
  assert.ok(tool, 'close_ruling is listed');
  assert.deepEqual([...tool.inputSchema.required].sort(), ['answer', 'cardId']);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['answer', 'cardId']);
  assert.match(tool.description, /Rulings/);
  const answer = PROPOSE_MCP_TOOLS.find((t) => t.name === 'answer_ask');
  assert.equal(answer.inputSchema.properties.status, undefined);
});

test('close_ruling refuses an unknown card id and queues nothing', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const r = call(hiveRoot, { cardId: 'ruling-nope', answer: ANSWER });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /unknown card/i);
    assert.deepEqual(queued(hiveRoot), []);
  } finally { rmTree(dir); }
});

test('close_ruling refuses a card outside the Rulings project and queues nothing', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const before = fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8');
    const r = call(hiveRoot, { cardId: 'camp-card', answer: ANSWER });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /Rulings/);
    assert.match(r.content[0].text, /PokeCamp/);
    assert.deepEqual(queued(hiveRoot), []);
    assert.equal(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8'), before, 'tasks.json is never written by the tool');
  } finally { rmTree(dir); }
});

test('close_ruling refuses a Rulings card that is already done, and a missing answer', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const done = call(hiveRoot, { cardId: 'ruling-closed', answer: ANSWER });
    assert.equal(done.isError, true);
    assert.match(done.content[0].text, /already done|closed/i);
    const empty = call(hiveRoot, { cardId: 'ruling-outside-sessions-restart-camp', answer: '  ' });
    assert.equal(empty.isError, true);
    assert.match(empty.content[0].text, /answer is required/i);
    assert.deepEqual(queued(hiveRoot), []);
  } finally { rmTree(dir); }
});

test('close_ruling on a Rulings card queues the close and returns the card id and title, leaving tasks.json alone', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const before = fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8');
    const r = call(hiveRoot, { cardId: 'ruling-outside-sessions-restart-camp', answer: ANSWER });
    assert.equal(r.isError, undefined);
    assert.match(r.content[0].text, /ruling-outside-sessions-restart-camp/);
    assert.match(r.content[0].text, /Outside sessions restart Camp/);
    assert.equal(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8'), before);
    const files = queued(hiveRoot);
    assert.equal(files.length, 1);
    const q = JSON.parse(fs.readFileSync(path.join(hiveRoot, RULING_CLOSES_DIR, files[0]), 'utf8'));
    assert.equal(q.cardId, 'ruling-outside-sessions-restart-camp');
    assert.equal(q.answer, ANSWER);
    assert.equal(q.source, '/media/vault');
  } finally { rmTree(dir); }
});

test('applyRulingCloses marks the card done with the answer as result, settles its open ASK ME and logs who closed it', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    assert.equal(writeRulingClose(hiveRoot, { cardId: 'ruling-outside-sessions-restart-camp', answer: ANSWER }, '/media/vault').ok, true);
    const h = harness(hiveRoot);
    assert.equal(applyRulingCloses(hiveRoot, h.deps), 1);
    const c = card(hiveRoot, 'ruling-outside-sessions-restart-camp');
    assert.equal(c.status, 'done');
    assert.equal(c.result, ANSWER);
    assert.equal(c.merge, false, 'a ruling has no branch to merge');
    assert.match(c.notes, /Ruling closed by a session outside the hive \(\/media\/vault\) via close_ruling/);
    assert.equal('notesAppend' in h.calls.patches[0].patch, false, 'audit note goes through notes, not notesAppend');
    assert.equal('notesAppend' in c, false);
    const qa = c.humanQA[c.humanQA.length - 1];
    assert.equal(qa.q, RULING_Q);
    assert.equal(qa.a, ANSWER);
    assert.equal(qa.via, RELAY_VIA);
    assert.equal(h.calls.logs.length, 1);
    assert.equal(h.calls.logs[0].kind, 'ruling-closed');
    assert.equal(h.calls.logs[0].id, 'ruling-outside-sessions-restart-camp');
    assert.equal(h.calls.logs[0].via, RELAY_VIA);
    assert.equal(h.calls.logs[0].source, '/media/vault');
    assert.deepEqual(queued(hiveRoot), []);
    assert.equal(queued(hiveRoot, '.done').length, 1);
    assert.deepEqual(h.calls.rejected, []);
  } finally { rmTree(dir); }
});

test('applyRulingCloses joins the audit note onto a prior string or array note', () => {
  for (const prior of ['earlier note', ['earlier note']]) {
    const tasks = cards();
    tasks[1].notes = prior;
    const { dir, hiveRoot } = tmpHive(tasks);
    try {
      writeRulingClose(hiveRoot, { cardId: 'ruling-no-ask', answer: ANSWER }, '/media/vault');
      const h = harness(hiveRoot);
      assert.equal(applyRulingCloses(hiveRoot, h.deps), 1);
      const n = card(hiveRoot, 'ruling-no-ask').notes;
      const text = Array.isArray(n) ? n.join('\n') : n;
      assert.equal(Array.isArray(n), Array.isArray(prior));
      assert.match(text, /earlier note/);
      assert.match(text, /Ruling closed by a session outside the hive/);
      assert.equal('notesAppend' in h.calls.patches[0].patch, false);
    } finally { rmTree(dir); }
  }
});

test('applyRulingCloses closes a Rulings card that has no open ASK ME, without touching humanQA', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    writeRulingClose(hiveRoot, { cardId: 'ruling-no-ask', answer: ANSWER }, '/media/vault');
    const h = harness(hiveRoot);
    assert.equal(applyRulingCloses(hiveRoot, h.deps), 1);
    const c = card(hiveRoot, 'ruling-no-ask');
    assert.equal(c.status, 'done');
    assert.equal(c.result, ANSWER);
    assert.equal(c.humanQA, undefined);
  } finally { rmTree(dir); }
});

test('applyRulingCloses rejects a queued close whose card was closed, moved out of Rulings or removed since', () => {
  for (const [label, mutate, reason] of [
    ['closed', (c) => ({ ...c, status: 'done', result: 'Boss closed it' }), /already done|closed/i],
    ['moved', (c) => ({ ...c, project: 'PokeCamp' }), /Rulings/],
    ['removed', () => null, /no longer exists/i]
  ]) {
    const { dir, hiveRoot } = tmpHive();
    try {
      writeRulingClose(hiveRoot, { cardId: 'ruling-outside-sessions-restart-camp', answer: ANSWER }, '/media/vault');
      const ledger = readTasks(hiveRoot);
      ledger.tasks = ledger.tasks.map((t) => (t.id === 'ruling-outside-sessions-restart-camp' ? mutate(t) : t)).filter(Boolean);
      fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify(ledger));
      const h = harness(hiveRoot);
      assert.equal(applyRulingCloses(hiveRoot, h.deps), 0, label);
      assert.deepEqual(h.calls.patches, [], label);
      assert.equal(h.calls.rejected.length, 1, label);
      assert.match(h.calls.rejected[0].reason, reason, label);
      assert.equal(h.calls.rejected[0].close.answer, ANSWER, label);
      assert.equal(queued(hiveRoot, '.failed').length, 1, label);
      assert.deepEqual(queued(hiveRoot), [], label);
    } finally { rmTree(dir); }
  }
});

test('applyRulingCloses leaves the close queued when the ledger write fails, so it retries', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    writeRulingClose(hiveRoot, { cardId: 'ruling-outside-sessions-restart-camp', answer: ANSWER }, '/media/vault');
    const h = harness(hiveRoot);
    assert.equal(applyRulingCloses(hiveRoot, { ...h.deps, patchTask: () => false }), 0);
    assert.equal(queued(hiveRoot).length, 1);
    assert.deepEqual(h.calls.logs, []);
  } finally { rmTree(dir); }
});

test('main applies queued ruling closes on a tick, logging through the hive and telling the Boss about a rejection', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainBrokers.ts'), 'utf8');
  const at = src.indexOf('applyRulingCloses(');
  assert.ok(at > 0, 'mainBrokers.ts (askRelayTick, moved out of index.ts) calls applyRulingCloses');
  const body = src.slice(at, at + 1200);
  assert.match(body, /patchTask/);
  assert.match(body, /log:/);
  assert.match(body, /to: 'boss'/);
});
