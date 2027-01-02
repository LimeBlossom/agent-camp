'use strict';

// A phone ask can carry a secret field naming a backend key slot (apikey:<backend>).
// The phone shows it as a masked input with Save; the value goes only to the
// encrypted backend key store, and the card records just "Saved".

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');
const { startPhoneServer } = loadTs('src/main/phone.ts');
const backendKeys = loadTs('src/main/backendKeys.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { askLime, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
const { answerAsk } = loadTs('src/shared/answerAsk.ts');

// A made-up value, never a real key.
const VALUE = 'sk-ant-FAKE-test-value-0123456789abcdef';
const SLOT = 'apikey:anthropic';
const Q = '**Paste the Console key for the credits pilot.**';

const keyCard = () => ({
  id: 'pilot', title: 'Credits pilot', project: 'PokeCamp', assignee: 'worker', status: 'blocked',
  humanQA: [{ q: Q, askedAt: '2026-12-01T00:00:00Z', secret: SLOT }],
});

/** A phone server over a temp hive folder: every dep that writes, writes a file there. */
function phone(tasks, opts = {}) {
  const hive = fs.mkdtempSync(path.join(os.tmpdir(), 'md-phone-key-'));
  const stored = {};
  const routed = [];
  const replies = [];
  const responses = [];
  const append = (name, obj) => fs.appendFileSync(path.join(hive, name), JSON.stringify(obj) + '\n');
  const writeTasks = () => fs.writeFileSync(path.join(hive, 'tasks.json'), JSON.stringify({ tasks }, null, 2));
  writeTasks();
  let handler;
  const deps = {
    token: () => 'tok',
    state: () => ({ agents: [{ id: 'worker', name: 'Bulbasaur' }] }),
    tasks: () => ({ tasks }),
    patchTask: (id, patch) => {
      Object.assign(tasks.find((t) => t.id === id), patch);
      writeTasks();
      append('log.jsonl', { event: 'task-patch', id, patch });
      return true;
    },
    sendToGod: (subject, body) => append('mail.jsonl', { to: 'boss', subject, body }),
    routeAnswer: (taskId, q, a) => { routed.push({ taskId, q, a }); append('log.jsonl', { event: 'human-answer', taskId, q, a }); },
    logAskReply: (row) => { replies.push(row); append('log.jsonl', row); },
    enqueue: (agentId, text) => { append('notifications.jsonl', { agentId, text }); return true; },
    roots: () => [],
    ...(opts.noStore ? {} : {
      saveBackendKey: (backend, key) => {
        const r = backendKeys.setBackendKey((ref, v) => { stored[ref] = v; return { ok: true }; }, backend, key);
        return r;
      },
    }),
  };
  const originalCreate = http.createServer, originalInterfaces = os.networkInterfaces;
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (cb) => { handler = cb; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer(deps));
  } finally {
    http.createServer = originalCreate;
    os.networkInterfaces = originalInterfaces;
  }
  return {
    hive, stored, routed, replies, responses,
    request(p, body, token = 'tok') {
      return new Promise((resolve, reject) => {
        const req = new EventEmitter();
        Object.assign(req, { url: p, method: body === undefined ? 'GET' : 'POST', headers: token ? { authorization: `Bearer ${token}` } : {} });
        req.destroy = () => reject(new Error('request destroyed'));
        let status;
        handler(req, {
          writeHead(code) { status = code; },
          setHeader() {},
          end(raw) {
            responses.push(String(raw));
            try { resolve({ status, body: JSON.parse(raw) }); } catch (e) { reject(e); }
          },
        });
        req.emit('data', Buffer.from(JSON.stringify(body ?? {})));
        req.emit('end');
      });
    },
  };
}

function everyFile(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? everyFile(path.join(dir, d.name)) : [path.join(dir, d.name)]);
}

test('the phone state marks a secret ask with its slot so the page can mask it', async () => {
  const p = phone([keyCard()]);
  const { body } = await p.request('/api/state');
  const ask = body.asks.find((a) => a.id === 'pilot');
  assert.equal(ask.secret, SLOT);
});

test('Save writes the value through the backend key store; the card and every hive file record only Saved', async () => {
  const tasks = [keyCard()];
  const p = phone(tasks);
  const r = await p.request('/api/secret', { taskId: 'pilot', q: Q, value: `  ${VALUE}\n` });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true, r.body.error);
  assert.deepEqual(p.stored, { [SLOT]: VALUE }, 'trimmed value stored under apikey:anthropic');
  const entry = tasks[0].humanQA[0];
  assert.equal(entry.a, 'Saved');
  assert.ok(entry.answeredAt);
  assert.deepEqual(p.routed.map((x) => x.a), ['Saved'], 'the agent is told Saved, never the value');
  // Fetch every phone view after the save, then scan files and payloads.
  await p.request('/api/state');
  await p.request('/api/task?id=pilot');
  for (const f of everyFile(p.hive)) assert.ok(!fs.readFileSync(f, 'utf8').includes(VALUE), `value leaked into ${path.basename(f)}`);
  for (const raw of p.responses) assert.ok(!raw.includes(VALUE), 'value leaked into a phone payload');
  assert.ok(!PHONE_PAGE.includes(VALUE));
});

test('Save keeps the spaces of a win11 password, which are part of it', async () => {
  const slot = 'apikey:win11-password';
  const tasks = [{ ...keyCard(), humanQA: [{ q: Q, askedAt: '2026-12-01T00:00:00Z', secret: slot }] }];
  const p = phone(tasks);
  const r = await p.request('/api/secret', { taskId: 'pilot', q: Q, value: ' made up ' });
  assert.equal(r.body.ok, true, r.body.error);
  assert.deepEqual(p.stored, { [slot]: ' made up ' });
});

test('Save settles every open copy of the secret ask', async () => {
  const ask = { q: Q, askedAt: '2026-12-01T00:00:00Z', secret: SLOT };
  const tasks = [{ ...keyCard(), humanQA: [ask, { ...ask, askedAt: '2026-12-01T01:00:00Z' }] }];
  const p = phone(tasks);
  const r = await p.request('/api/secret', { taskId: 'pilot', q: Q, value: VALUE });
  assert.equal(r.body.ok, true, r.body.error);
  assert.deepEqual(tasks[0].humanQA.map((e) => e.a), ['Saved', 'Saved']);
});

test('a phone answer settles every open copy of the question, and no other entry', async () => {
  const at = '2026-12-01T00:00:00Z';
  const plain = 'Red or blue?';
  const dismissed = { q: plain, askedAt: at, dismissedAt: at };
  const other = { q: 'Which size?', askedAt: at };
  const answered = { q: plain, askedAt: at, a: 'Green', answeredAt: at };
  const tasks = [{ ...keyCard(), humanQA: [{ q: plain, askedAt: at }, dismissed, other, answered, { q: plain, askedAt: '2026-12-01T01:00:00Z' }] }];
  const p = phone(tasks);
  const r = await p.request('/api/answer', { taskId: 'pilot', q: plain, text: 'Blue' });
  assert.equal(r.body.ok, true, r.body.error);
  const qa = tasks[0].humanQA;
  assert.equal(qa[4].a, 'Blue');
  assert.equal(qa[0].a, 'Blue', 'the older open copy takes the same answer');
  assert.equal(qa[0].answeredAt, qa[4].answeredAt);
  assert.deepEqual([qa[1], qa[2], qa[3]], [dismissed, other, answered], 'dismissed, different and answered entries are untouched');
  assert.equal(p.routed.length, 1, 'the answer is routed once');
});

test('empty or whitespace input is rejected and nothing is stored or answered', async () => {
  for (const value of ['', '   ', '\n\t']) {
    const tasks = [keyCard()];
    const p = phone(tasks);
    const r = await p.request('/api/secret', { taskId: 'pilot', q: Q, value });
    assert.equal(r.body.ok, false, JSON.stringify(value));
    assert.deepEqual(p.stored, {});
    assert.equal(tasks[0].humanQA[0].a, undefined);
  }
});

test('an unauthenticated phone request cannot write a key', async () => {
  for (const token of [null, 'wrong']) {
    const tasks = [keyCard()];
    const p = phone(tasks);
    const r = await p.request('/api/secret', { taskId: 'pilot', q: Q, value: VALUE }, token);
    assert.equal(r.status, 401);
    assert.deepEqual(p.stored, {});
    assert.equal(tasks[0].humanQA[0].a, undefined);
  }
});

test('a key can only be saved against an open secret ask, into the slot that ask names', async () => {
  const plain = { ...keyCard(), humanQA: [{ q: Q, askedAt: '2026-12-01T00:00:00Z' }] };
  let p = phone([plain]);
  assert.equal((await p.request('/api/secret', { taskId: 'pilot', q: Q, value: VALUE })).body.ok, false, 'no secret slot on the ask');
  assert.deepEqual(p.stored, {});
  p = phone([keyCard()]);
  assert.equal((await p.request('/api/secret', { taskId: 'pilot', q: 'Other?', value: VALUE })).body.ok, false, 'question changed');
  assert.equal((await p.request('/api/secret', { taskId: 'pilot', q: Q, value: VALUE, slot: 'apikey:openai' })).body.ok, true);
  assert.deepEqual(Object.keys(p.stored), [SLOT], 'a slot in the request body is ignored; the ask names the slot');
  const bad = { ...keyCard(), humanQA: [{ q: Q, askedAt: '2026-12-01T00:00:00Z', secret: 'integration:github' }] };
  p = phone([bad]);
  assert.equal((await p.request('/api/secret', { taskId: 'pilot', q: Q, value: VALUE })).body.ok, false, 'only apikey:<known backend> slots');
  assert.deepEqual(p.stored, {});
});

test('a store failure saves no answer and the error never echoes the value', async () => {
  const tasks = [keyCard()];
  const p = phone(tasks, { noStore: true });
  const r = await p.request('/api/secret', { taskId: 'pilot', q: Q, value: VALUE });
  assert.equal(r.body.ok, false);
  assert.equal(tasks[0].humanQA[0].a, undefined);
  for (const raw of p.responses) assert.ok(!raw.includes(VALUE));
});

test('a plain answer on a secret ask is refused on the phone and on the desktop, so the value cannot land on the card', async () => {
  const tasks = [keyCard()];
  const p = phone(tasks);
  const r = await p.request('/api/answer', { taskId: 'pilot', q: Q, text: VALUE });
  assert.equal(r.body.ok, false);
  assert.equal(tasks[0].humanQA[0].a, undefined);
  assert.deepEqual(p.replies, [], 'a key posted as a reply gets no log row, not even its length');
  for (const f of everyFile(p.hive)) assert.ok(!fs.readFileSync(f, 'utf8').includes(VALUE));
  const card = keyCard();
  const saved = await answerAsk(
    { patchTask: async () => { throw new Error('must not patch'); }, humanAnswer: async () => { throw new Error('must not mail'); } },
    card, card.humanQA[0], VALUE);
  assert.equal(saved, null);
});

test('a plain phone reply logs its attempt and outcome with the card id and length, never the text', async () => {
  const plain = { ...keyCard(), humanQA: [{ q: 'Which color?', askedAt: '2026-12-01T00:00:00Z' }] };
  const p = phone([plain]);
  const text = 'The blue one, for the reasons I gave.';
  const send = (q) => p.request('/api/answer', { taskId: 'pilot', q, text });
  assert.equal((await send('An older question')).body.ok, false);
  assert.equal((await send('Which color?')).body.ok, true);
  assert.equal((await send('Which color?')).body.ok, true, 'a retry of a recorded reply is not refused');
  assert.equal(p.routed.length, 1, 'and is not mailed twice');
  assert.deepEqual(p.replies.map((r) => [r.stage, r.reason]), [
    ['sent', undefined], ['failed', 'ask-closed'], ['sent', undefined], ['recorded', undefined], ['sent', undefined], ['recorded', undefined]
  ]);
  for (const r of p.replies) assert.deepEqual([r.kind, r.cardId, r.surface, r.length], ['ask-reply', 'pilot', 'phone', text.length]);
  assert.ok(!JSON.stringify(p.replies).includes('blue'));
});

test('backend key store helper: shared by Settings and the phone, known slots only, empty refused', () => {
  const calls = [];
  const set = (ref, v) => { calls.push([ref, v]); return { ok: true }; };
  assert.deepEqual(backendKeys.setBackendKey(set, 'anthropic', 'k1'), { ok: true });
  assert.equal(backendKeys.setBackendKey(set, 'nope', 'k1').ok, false);
  assert.equal(backendKeys.setBackendKey(set, 'anthropic', '').ok, false);
  assert.deepEqual(calls, [['apikey:anthropic', 'k1']]);
  assert.equal(backendKeys.secretSlotBackend('apikey:anthropic'), 'anthropic');
  assert.equal(backendKeys.secretSlotBackend('apikey:nope'), null);
  assert.equal(backendKeys.secretSlotBackend('integration:github'), null);
  const src = indexSource();
  const handler = src.slice(src.indexOf("ipcMain.handle('providerKey:set'"), src.indexOf("ipcMain.handle('providerKey:has'"));
  assert.match(handler, /setBackendKey\(/, 'Settings > Backend keys writes through the same helper');
});

test('the phone page renders a secret ask as a masked input with Save, posting to /api/secret', () => {
  const script = PHONE_PAGE.slice(PHONE_PAGE.indexOf('<script>') + 8, PHONE_PAGE.lastIndexOf('</script>'));
  assert.doesNotThrow(() => new vm.Script(script));
  assert.match(script, /type\s*=\s*'password'|\.type = 'password'|'type', 'password'/);
  assert.match(script, /\/api\/secret/);
  assert.match(script, /q\.secret/);
  assert.match(script, /'Save'/);
});

test('humanQAAppend can carry a secret slot; the card entry keeps it; unknown slots are refused', () => {
  const tasks = [{ id: 'pilot', title: 'T', status: 'blocked', assignee: 'worker', dependsOn: [] }];
  const ok = planTaskMessage({ act: 'task-patch', body: { id: 'pilot', humanQAAppend: { q: Q, secret: SLOT } }, sender: 'god', isBoss: true, tasks, now: '2026-12-01T00:00:00Z' });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.patch.humanQA.at(-1).secret, SLOT);
  const bad = planTaskMessage({ act: 'task-patch', body: { id: 'pilot', humanQAAppend: { q: Q, secret: 'integration:github' } }, sender: 'god', isBoss: true, tasks, now: '2026-12-01T00:00:00Z' });
  assert.equal(bad.ok, false);
});

test('ask_lime can request a secret slot: a decision with secret needs no answers; result or on_approve with secret is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ask-secret-'));
  const hiveRoot = path.join(dir, 'hive');
  fs.mkdirSync(hiveRoot, { recursive: true });
  const base = { hiveRoot, agentId: 'god', cardId: 'pilot', kind: 'decision', questionMd: Q, outboxDir: path.join(dir, 'out') };
  const res = askLime({ ...base, secret: SLOT });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.patchPayload.body.humanQAAppend.secret, SLOT);
  assert.equal(res.patchPayload.body.humanQAAppend.answers, undefined);
  assert.equal(askLime({ ...base, secret: 'integration:github' }).ok, false);
  assert.equal(askLime({ ...base, kind: 'result', label: 'answer', secret: SLOT }).ok, false);
  const tool = CAMP_MCP_TOOLS.find((t) => t.name === 'ask_lime');
  assert.ok(tool.inputSchema.properties.secret, 'ask_lime exposes secret');
});
