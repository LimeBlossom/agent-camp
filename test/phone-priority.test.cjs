'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const os = require('node:os');
const vm = require('node:vm');
const loadTs = require('../test-support/load-ts.cjs');
const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');
const { startPhoneServer } = loadTs('src/main/phone.ts');
const { unbacklogPatch, unbacklogMailBody } = loadTs('src/shared/backlog.ts');

const shelved = () => ({
  id: 'shelved', title: 'Later card', project: 'WWR', assignee: 'worker',
  status: 'blocked', backloggedAt: '2026-10-30T12:00:00Z',
  description: 'Read the full deferred plan.',
  humanQA: [{ q: 'Which approach should we use?' }],
});

// Capture the real HTTP handler without opening the production port or requiring Tailscale.
function phone(tasks = [shelved()], patchOk = true, extra = {}) {
  let handler;
  const originalCreate = http.createServer, originalInterfaces = os.networkInterfaces;
  const patches = [], mail = [];
  const deps = {
    token: () => 'secret',
    state: () => ({ agents: [{ id: 'worker', name: 'Fuecoco' }] }),
    tasks: () => ({ tasks }),
    patchTask: (id, patch, opts) => {
      patches.push({ id, patch, opts });
      if (patchOk) Object.assign(tasks.find((t) => t.id === id), patch);
      return patchOk;
    },
    sendToGod: (subject, body) => mail.push({ subject, body }),
    enqueue: () => false, roots: () => [], ...extra,
  };
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (callback) => {
      handler = callback;
      return { on() {}, listen() {} };
    };
    assert.ok(startPhoneServer(deps));
  } finally {
    http.createServer = originalCreate;
    os.networkInterfaces = originalInterfaces;
  }
  return {
    patches, mail,
    request(path, body, token = 'secret') {
      return new Promise((resolve, reject) => {
        const req = new EventEmitter();
        Object.assign(req, { url: path, method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer ' + token } });
        req.destroy = () => reject(new Error('request destroyed'));
        let status;
        handler(req, {
          writeHead(code) { status = code; },
          end(raw) { try { resolve({ status, body: JSON.parse(raw) }); } catch (e) { reject(e); } },
        });
        req.emit('data', Buffer.from(JSON.stringify(body ?? {})));
        req.emit('end');
      });
    },
  };
}


const card = (extra = {}) => ({ id: 'c1', title: 'Card', status: 'todo', priority: 'medium', ...extra });

test('a valid priority change patches the card as Lime, like the desktop picker', async () => {
  for (const level of ['next', 'high', 'medium', 'low']) {
    const tasks = [card({ priority: 'low' })];
    const p = phone(tasks);
    const { status, body } = await p.request('/api/priority', { id: 'c1', priority: level });
    assert.equal(status, 200);
    assert.deepEqual(body, { ok: true });
    assert.deepEqual(p.patches, [{ id: 'c1', patch: { priority: level }, opts: { actor: 'lime' } }]);
    assert.equal(tasks[0].priority, level);
  }
});

test('priority is trimmed and lowercased like the desktop path', async () => {
  const p = phone([card()]);
  const { body } = await p.request('/api/priority', { id: 'c1', priority: ' HIGH ' });
  assert.equal(body.ok, true);
  assert.equal(p.patches[0].patch.priority, 'high');
});

test('a bad priority or unknown id is refused and the ledger is unchanged', async () => {
  for (const payload of [
    { id: 'c1', priority: 'urgent' }, { id: 'c1', priority: 3 }, { id: 'c1' }, { id: 'c1', priority: '' },
    { id: 'nope', priority: 'high' }, { priority: 'high' }, { id: 7, priority: 'high' },
  ]) {
    const tasks = [card()];
    const p = phone(tasks);
    const { status, body } = await p.request('/api/priority', payload);
    assert.equal(status, 200);
    assert.equal(body.ok, false, JSON.stringify(payload));
    assert.ok(body.error);
    assert.deepEqual(p.patches, [], JSON.stringify(payload));
    assert.equal(tasks[0].priority, 'medium');
  }
});

test('a refused patch reports the error', async () => {
  const p = phone([card()], false);
  const { body } = await p.request('/api/priority', { id: 'c1', priority: 'high' });
  assert.equal(body.ok, false);
  assert.ok(body.error);
});

test('the priority route needs the same token as the other phone POSTs', async () => {
  const p = phone([card()]);
  for (const path of ['/api/priority', '/api/unbacklog']) {
    const r = await p.request(path, { id: 'c1', taskId: 'c1', priority: 'high' }, 'wrong');
    assert.equal(r.status, 401, path);
  }
  assert.deepEqual(p.patches, []);
});

test('the detail payload carries the normalized level for a legacy numeric priority', async () => {
  const p = phone([card({ priority: 5 }), card({ id: 'c2', priority: undefined })]);
  assert.equal((await p.request('/api/task?id=c1')).body.task.priorityLevel, 'high');
  assert.equal((await p.request('/api/task?id=c2')).body.task.priorityLevel, 'medium');
  assert.match(PHONE_PAGE, /t\.priorityLevel/);
});

test('the phone detail view offers the four levels and posts to /api/priority', () => {
  assert.match(PHONE_PAGE, /\/api\/priority/);
  assert.match(PHONE_PAGE, /prioPicker|priority-picker/);
});
