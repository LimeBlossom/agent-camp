'use strict';

// The Boss records an answer Lime gave in the Boss chat on the card's open ASK ME,
// through the same queue + apply path the camp-propose relay uses (askRelay.ts).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { ASK_ANSWERS_DIR, BOSS_CHAT_VIA, listOpenAsks, applyAskAnswers, rejectionMail } = loadTs('src/main/askRelay.ts');
const { CAMP_MCP_TOOLS, handleCampMcpCall } = loadTs('src/main/campTools.ts');
const { startPhoneServer } = loadTs('src/main/phone.ts');

const OPEN_Q = 'Should the fix cover both parts?';
const BOSS = 'god-test';

function cards() {
  return [
    {
      id: 'camp-merged-mail', title: 'Merged mail', status: 'blocked', assignee: 'charmander-x', project: 'PokeCamp',
      humanQA: [
        { q: 'Old question', a: 'old answer', askedAt: '2026-11-20T00:00:00.000Z', answeredAt: '2026-11-20T01:00:00.000Z' },
        { q: OPEN_Q, askedAt: '2026-11-30T01:00:00.000Z' }
      ]
    },
    { id: 'answered-only', title: 'Answered', status: 'todo', humanQA: [{ q: 'Q', a: 'A' }] },
    { id: 'dismissed-only', title: 'Dismissed', status: 'blocked', humanQA: [{ q: 'Q', dismissedAt: '2026-11-24T00:00:00.000Z' }] },
    { id: 'no-qa', title: 'Plain', status: 'todo' }
  ];
}

function tmpHive() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-boss-answer-'));
  const hiveRoot = path.join(dir, 'hive');
  fs.mkdirSync(path.join(hiveRoot, 'agents', BOSS, 'outbox'), { recursive: true });
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks: cards() }));
  return { dir, hiveRoot };
}

const readTasks = (hiveRoot) => JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8'));
const pending = (hiveRoot) => {
  const d = path.join(hiveRoot, ASK_ANSWERS_DIR);
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.json')) : [];
};
const call = (hiveRoot, args) => handleCampMcpCall('answer_ask', args, { hiveRoot, agentId: BOSS });

function harness(hiveRoot) {
  const calls = { patches: [], routed: [], rejected: [] };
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
      routeAnswer: (id, q, a) => calls.routed.push({ id, q, a }),
      reject: (relay, reason) => calls.rejected.push({ relay, reason })
    }
  };
}

function phoneAsks(hiveRoot) {
  let handler;
  const originalCreate = http.createServer, originalInterfaces = os.networkInterfaces;
  const deps = {
    token: () => 'secret', state: () => ({ agents: [] }), tasks: () => readTasks(hiveRoot),
    patchTask: () => false, sendToGod: () => {}, enqueue: () => false, roots: () => []
  };
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (cb) => { handler = cb; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer(deps));
  } finally {
    http.createServer = originalCreate;
    os.networkInterfaces = originalInterfaces;
  }
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    Object.assign(req, { url: '/api/state', method: 'GET', headers: { authorization: 'Bearer secret' } });
    req.destroy = () => reject(new Error('request destroyed'));
    handler(req, { writeHead() {}, end(raw) { try { resolve(JSON.parse(raw).asks); } catch (e) { reject(e); } } });
    req.emit('data', Buffer.from('{}'));
    req.emit('end');
  });
}

test('the Boss camp MCP lists answer_ask, taking card_id and answer and no status field', () => {
  const tool = CAMP_MCP_TOOLS.find((t) => t.name === 'answer_ask');
  assert.ok(tool, 'answer_ask is a camp tool');
  assert.deepEqual([...tool.inputSchema.required].sort(), ['answer', 'card_id']);
  assert.equal(tool.inputSchema.properties.status, undefined);
});

test('answer_ask queues the answer with via boss-chat and the Boss id, without touching tasks.json', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const before = fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8');
    const r = call(hiveRoot, { card_id: 'camp-merged-mail', answer: ' Fix both ' });
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.match(r.content[0].text, /camp-merged-mail/);
    assert.ok(r.content[0].text.includes(OPEN_Q), 'the reply names the question answered');
    assert.equal(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8'), before, 'the harness stays the only writer of tasks.json');
    const files = pending(hiveRoot);
    assert.equal(files.length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(hiveRoot, ASK_ANSWERS_DIR, files[0]), 'utf8'));
    assert.equal(saved.cardId, 'camp-merged-mail');
    assert.equal(saved.q, OPEN_Q);
    assert.equal(saved.answer, 'Fix both');
    assert.equal(BOSS_CHAT_VIA, 'boss-chat');
    assert.equal(saved.via, BOSS_CHAT_VIA);
    assert.equal(saved.source, BOSS);
  } finally { rmTree(dir); }
});

test('answer_ask refuses a card with no open ask, an unknown card and an empty answer, and queues nothing', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    for (const id of ['no-qa', 'answered-only', 'dismissed-only']) {
      const r = call(hiveRoot, { card_id: id, answer: 'yes' });
      assert.equal(r.isError, true, id);
      assert.match(r.content[0].text, /no open ask/i, id);
    }
    const unknown = call(hiveRoot, { card_id: 'nope', answer: 'yes' });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /unknown card/i);
    const empty = call(hiveRoot, { card_id: 'camp-merged-mail', answer: '  ' });
    assert.equal(empty.isError, true);
    assert.match(empty.content[0].text, /answer/i);
    assert.deepEqual(pending(hiveRoot), []);
  } finally { rmTree(dir); }
});

test('answer_ask refuses an approval word with no approve or tokens ask behind it, but records one with either', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const tasks = cards();
    tasks[0].approveAction = { q: OPEN_Q };
    tasks.push({ id: 'tokens-ask', title: 'T', status: 'blocked', humanQA: [{ q: 'More tokens?', tokensAsk: true, askedAt: '2026-11-30T01:00:00.000Z' }] });
    fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks }));
    for (const id of ['camp-merged-mail', 'tokens-ask']) {
      const r = call(hiveRoot, { card_id: id, answer: 'Yes' });
      assert.equal(r.isError, undefined, id + ': ' + r.content[0].text);
    }
    assert.equal(pending(hiveRoot).length, 2);
    // no approveAction: same card, the approval word is refused; a real choice still queues
    fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks: cards() }));
    const refused = call(hiveRoot, { card_id: 'camp-merged-mail', answer: 'Looks good' });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /not an approve or tokens ask/);
    assert.equal(pending(hiveRoot).length, 2, 'nothing new queued');
    const choice = call(hiveRoot, { card_id: 'camp-merged-mail', answer: 'Fix both parts' });
    assert.equal(choice.isError, undefined);
    assert.equal(pending(hiveRoot).length, 3);
  } finally { rmTree(dir); }
});

test('applying a boss-chat answer fills a + answeredAt with via boss-chat and routes it like a UI answer', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    call(hiveRoot, { card_id: 'camp-merged-mail', answer: 'Fix both' });
    const h = harness(hiveRoot);
    assert.equal(applyAskAnswers(hiveRoot, h.deps), 1);
    const card = readTasks(hiveRoot).tasks.find((t) => t.id === 'camp-merged-mail');
    const entry = card.humanQA.find((e) => e.q === OPEN_Q);
    assert.equal(entry.a, 'Fix both');
    assert.ok(entry.answeredAt);
    assert.equal(entry.via, 'boss-chat');
    assert.equal(entry.relayedFrom, BOSS);
    assert.equal(card.humanQA[0].via, undefined, 'earlier entries are untouched');
    assert.deepEqual(h.calls.patches.map((p) => Object.keys(p.patch)), [['humanQA']], 'no status change, no close');
    assert.deepEqual(h.calls.routed, [{ id: 'camp-merged-mail', q: OPEN_Q, a: 'Fix both' }]);
    assert.deepEqual(pending(hiveRoot), []);
  } finally { rmTree(dir); }
});

test('a relay file naming an unknown via is recorded as camp-propose, so provenance is never free text', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const qdir = path.join(hiveRoot, ASK_ANSWERS_DIR);
    fs.mkdirSync(qdir, { recursive: true });
    fs.writeFileSync(path.join(qdir, '1-1-1.json'), JSON.stringify({ cardId: 'camp-merged-mail', q: OPEN_Q, answer: 'ok', via: 'made-up', source: '/x', relayedAt: 'now' }));
    applyAskAnswers(hiveRoot, harness(hiveRoot).deps);
    const entry = readTasks(hiveRoot).tasks.find((t) => t.id === 'camp-merged-mail').humanQA.find((e) => e.q === OPEN_Q);
    assert.equal(entry.via, 'camp-propose');
  } finally { rmTree(dir); }
});

test('after the boss-chat answer lands, the ASK ME list and the phone no longer show the question', async () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    assert.equal((await phoneAsks(hiveRoot)).length, 1, 'open before');
    call(hiveRoot, { card_id: 'camp-merged-mail', answer: 'Fix both' });
    applyAskAnswers(hiveRoot, harness(hiveRoot).deps);
    assert.deepEqual(listOpenAsks(hiveRoot), []);
    assert.deepEqual(await phoneAsks(hiveRoot), []);
  } finally { rmTree(dir); }
});

test('an approval word queued while approveAction existed is rejected once it is cleared', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const tasks = cards();
    tasks[0].approveAction = { q: OPEN_Q };
    fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks }));
    assert.equal(call(hiveRoot, { card_id: 'camp-merged-mail', answer: 'Yes' }).isError, undefined);
    fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks: cards() }));
    const h = harness(hiveRoot);
    assert.equal(applyAskAnswers(hiveRoot, h.deps), 0);
    assert.equal(h.calls.rejected.length, 1);
    assert.deepEqual(h.calls.patches, []);
    assert.deepEqual(pending(hiveRoot), []);
    assert.equal(fs.readdirSync(path.join(hiveRoot, ASK_ANSWERS_DIR, '.failed')).length, 1);
  } finally { rmTree(dir); }
});

test('a boss-chat answer that can no longer land tells the Boss it came from its own answer_ask, not camp-propose', () => {
  const mail = rejectionMail({ cardId: 'c', q: 'Q', answer: 'A', via: 'boss-chat', source: BOSS, relayedAt: 'now' }, 'the card no longer exists');
  assert.match(mail.subject, /c/);
  assert.match(mail.body, /answer_ask/);
  assert.doesNotMatch(mail.body, /camp-propose|outside the hive/);
  const outside = rejectionMail({ cardId: 'c', q: 'Q', answer: 'A', via: 'camp-propose', source: '/src/a', relayedAt: 'now' }, 'gone');
  assert.match(outside.body, /camp-propose/);
  assert.match(outside.body, /\/src\/a/);
});
