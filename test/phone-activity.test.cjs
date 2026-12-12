'use strict';

// Live activity on the floor cards and the read-only /api/transcript tail.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const loadTs = require('../test-support/load-ts.cjs');
// The app's better-sqlite3 binary is built for Electron. Feed recorded step
// shapes through its read-only query interface under the plain Node test runner.
const agyRows = new Map();
const originalLoad = Module._load;
let phoneApi;
try {
  Module._load = function (request, ...args) {
    if (request !== 'better-sqlite3') return originalLoad.call(this, request, ...args);
    return class {
      constructor(file, options) {
        assert.equal(options.readonly, true);
        this.rows = agyRows.get(file);
        if (!this.rows) throw new Error('Conversation missing');
      }
      prepare(query) {
        assert.match(query, /from steps/i);
        assert.match(query, /order by idx desc/i);
        assert.match(query, /limit/i);
        return { iterate: () => this.rows.slice().reverse() };
      }
      close() {}
    };
  };
  phoneApi = loadTs('src/main/phone.ts');
} finally {
  Module._load = originalLoad;
}
const { startPhoneServer, stripAnsi, tailLines } = phoneApi;

function phone(extra = {}) {
  let handler;
  const originalCreate = http.createServer, originalInterfaces = os.networkInterfaces;
  const enqueued = [];
  const deps = {
    token: () => 'secret',
    state: () => ({ agents: [{ id: 'worker', name: 'Fuecoco', status: 'working', action: 'editing foo.ts' }] }),
    tasks: () => ({ tasks: [] }),
    patchTask: () => true, sendToGod() {}, roots: () => [],
    enqueue: (...a) => { enqueued.push(a); return true; },
    activity: (id) => (id === 'worker' ? { actionSince: 1000, lastOutputAt: 2000 } : undefined),
    transcript: (id) => (id === 'worker' ? 'one\r\ntwo\r\n' : null),
    ...extra,
  };
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (cb) => { handler = cb; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer(deps));
  } finally {
    http.createServer = originalCreate;
    os.networkInterfaces = originalInterfaces;
  }
  return {
    enqueued,
    request(p, { auth = 'Bearer secret', method = 'GET' } = {}) {
      return new Promise((resolve, reject) => {
        const req = new EventEmitter();
        Object.assign(req, { url: p, method, headers: auth ? { authorization: auth } : {} });
        req.destroy = () => reject(new Error('destroyed'));
        let status;
        handler(req, { writeHead(c) { status = c; }, end(raw) { try { resolve({ status, body: JSON.parse(raw) }); } catch (e) { reject(e); } } });
        req.emit('end');
      });
    },
  };
}

test('snapshot carries actionSince and lastOutputAt per agent', async () => {
  const { body } = await phone().request('/api/state');
  assert.equal(body.agents[0].action, 'editing foo.ts');
  assert.equal(body.agents[0].actionSince, 1000);
  assert.equal(body.agents[0].lastOutputAt, 2000);
});

test('snapshot activity fields are null when the app has none', async () => {
  const { body } = await phone({ activity: undefined }).request('/api/state');
  assert.equal(body.agents[0].actionSince, null);
  assert.equal(body.agents[0].lastOutputAt, null);
});

test('transcript returns the agent output lines', async () => {
  const { status, body } = await phone().request('/api/transcript?id=worker');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(body.lines, ['one', 'two']);
  assert.equal(body.truncated, false);
});

test('transcript needs the token', async () => {
  const p = phone();
  assert.equal((await p.request('/api/transcript?id=worker', { auth: '' })).status, 401);
  assert.equal((await p.request('/api/transcript?id=worker', { auth: 'Bearer wrong' })).status, 401);
});

test('transcript for an unknown agent is a clean error', async () => {
  const { status, body } = await phone().request('/api/transcript?id=nobody');
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: false, error: 'agent not found' });
  assert.deepEqual((await phone().request('/api/transcript')).body, { ok: false, error: 'agent not found' });
});

test('transcript is read-only: POST is refused and nothing is enqueued', async () => {
  const p = phone();
  const r = await p.request('/api/transcript?id=worker', { method: 'POST' });
  assert.notEqual(r.status, 200);
  assert.equal(p.enqueued.length, 0);
});

test('transcript is bounded to 400 lines', async () => {
  const raw = Array.from({ length: 1000 }, (_, i) => 'line' + i).join('\n');
  const { body } = await phone({ transcript: () => raw }).request('/api/transcript?id=worker');
  assert.equal(body.lines.length, 400);
  assert.equal(body.lines[399], 'line999');
  assert.equal(body.lines[0], 'line600');
  assert.equal(body.truncated, true);
});

test('transcript is bounded to 64 KB, keeping the newest lines', async () => {
  const raw = Array.from({ length: 300 }, (_, i) => String(i).padStart(3, '0') + 'x'.repeat(496)).join('\n');
  const { body } = await phone({ transcript: () => raw }).request('/api/transcript?id=worker');
  const bytes = Buffer.byteLength(body.lines.join('\n'));
  assert.ok(bytes <= 64 * 1024, 'bytes ' + bytes);
  assert.ok(body.lines[body.lines.length - 1].startsWith('299'));
  assert.equal(body.truncated, true);
});

test('transcript strips ANSI escape codes', async () => {
  const raw = '\x1b[31mred\x1b[0m text\n\x1b]0;title\x07\x1b[2K\x1b[1;1Hnext \x1b(Bline';
  const { body } = await phone({ transcript: () => raw }).request('/api/transcript?id=worker');
  assert.deepEqual(body.lines, ['red text', 'next line']);
});

test('stripAnsi and tailLines helpers', () => {
  assert.equal(stripAnsi('\x1b[1mbold\x1b[0m'), 'bold');
  assert.equal(stripAnsi('a\x07b\rc'), 'ab\rc');
  assert.deepEqual(tailLines('a\nb\nc', 2, 1000).lines, ['b', 'c']);
});

test('cursor redraws preserve real fallback output and collapse changing spinners', async () => {
  const frame = (i) => `\x1b[3A\x1b[2K✔ Applied patch\r\n⠋ Working (${i}s • esc to interrupt)\r\n? for shortcuts\r\n`;
  const raw = 'Build completed\r\n' + Array.from({ length: 600 }, (_, i) => frame(i)).join('');
  const { body } = await phone({ transcript: () => raw }).request('/api/transcript?id=worker');
  assert.deepEqual(body.lines, ['Build completed', '✔ Applied patch', 'Thinking…']);
  assert.equal(body.truncated, false);
});

test('a bare carriage-return spinner cannot overwrite the last substantive fallback line', async () => {
  const raw = 'Tests passed\r⠋ Thinking 1s\r⠙ Thinking 2s';
  const { body } = await phone({ transcript: () => raw }).request('/api/transcript?id=worker');
  assert.deepEqual(body.lines, ['Tests passed', 'Thinking…']);
});

test('fallback keeps legitimate repeated plain output and clears a stale spinner', async () => {
  const raw = 'retrying\r\nretrying\r\n⠋ Working (1s • esc to interrupt)\r\nConnection restored\r\n';
  const { body } = await phone({ transcript: () => raw }).request('/api/transcript?id=worker');
  assert.deepEqual(body.lines, ['retrying', 'retrying', 'Connection restored']);
});

let nextFixture = 0;
function sessionPath(provider, records) {
  const file = path.join(os.homedir(), 'phone-fixture-' + nextFixture++);
  if (provider === 'antigravity') agyRows.set(file, records);
  else fs.writeFileSync(file, records.map((record) => JSON.stringify(record) + '\n').join('') + '{"partial":');
  return { provider, path: file };
}

function claude(type, content) {
  return { type, message: { role: type, content } };
}
function codex(type, payload = {}, envelope = 'response_item') {
  return { type: envelope, payload: { type, ...payload } };
}
function field(n, value) {
  const bytes = Buffer.from(value);
  const varint = (x) => {
    const result = [];
    while (x >= 128) { result.push((x % 128) + 128); x = Math.floor(x / 128); }
    return Buffer.from([...result, x]);
  };
  return Buffer.concat([varint(n * 8 + 2), varint(bytes.length), bytes]);
}
function agy(step_type, body = {}) {
  return { step_type, status: 3, ...body };
}

const providers = [
  {
    provider: 'claude',
    user: claude('user', [{ type: 'text', text: 'Check the build' }]),
    assistant: (text) => claude('assistant', [{ type: 'text', text }]),
    tool: claude('assistant', [{ type: 'tool_use', id: 'call', name: 'Read', input: { file_path: 'build.log' } }]),
    result: claude('user', [{ type: 'tool_result', tool_use_id: 'call', content: 'done' }]),
    failure: claude('user', [{ type: 'tool_result', tool_use_id: 'bad', content: 'File missing', is_error: true }]),
    thinking: claude('assistant', [{ type: 'thinking', thinking: 'private reasoning' }])
  },
  {
    provider: 'codex',
    user: codex('message', { role: 'user', content: [{ type: 'input_text', text: 'Check the build' }] }),
    assistant: (text) => codex('message', { role: 'assistant', content: [{ type: 'output_text', text }] }),
    tool: codex('function_call', { name: 'Read', call_id: 'call', arguments: '{"file_path":"build.log"}' }),
    result: codex('function_call_output', { call_id: 'call', output: 'done' }),
    failure: codex('error', { message: 'File missing' }, 'event_msg'),
    thinking: codex('reasoning', { summary: [{ text: 'private reasoning' }] })
  },
  {
    provider: 'antigravity',
    user: agy(14, { step_payload: field(19, field(2, 'Check the build')) }),
    assistant: (text) => agy(15, { step_payload: field(20, field(1, text)) }),
    tool: agy(132, {
      metadata: field(4, field(2, 'Read')),
      step_payload: field(140, field(1, Buffer.concat([field(1, 'toolSummary'), field(2, 'Read build.log')])))
    }),
    result: null, // Agy persists the call and its outcome in the same step.
    failure: agy(132, { status: 7, error_details: field(2, 'File missing') }),
    thinking: agy(15, { status: 2, step_payload: field(20, field(3, 'private reasoning')) })
  }
];

for (const { provider, user, assistant, tool, result, failure, thinking } of providers) {
  test(provider + ' structured activity wins and thinking leaves preceding output visible', async () => {
    const session = sessionPath(provider, [user, assistant('The build passed'), tool, result, failure, thinking].filter(Boolean));
    const { body } = await phone({
      sessionTranscript: () => session,
      transcript: () => 'terminal chrome\r\n⠋ Working (2s • esc to interrupt)'
    }).request('/api/transcript?id=worker');
    const text = body.lines.join('\n');
    assert.match(text, /Check the build/);
    assert.match(text, /The build passed/);
    assert.match(text, /(?:Tool|Read).*build\.log/i);
    assert.match(text, /Tool.*(?:done|completed)/i);
    assert.match(text, /File missing/);
    assert.doesNotMatch(text, /terminal chrome|private reasoning/);
    assert.equal(body.lines.at(-1), 'Thinking…');
    assert.equal(body.lines.filter((line) => line === 'Thinking…').length, 1);
  });

  test(provider + ' structured activity is bounded and keeps recent messages', async () => {
    const records = Array.from({ length: 500 }, (_, i) => assistant('message-' + i + ' ' + '界'.repeat(125)));
    const { body } = await phone({
      sessionTranscript: () => sessionPath(provider, records), transcript: () => null
    }).request('/api/transcript?id=worker');
    assert.equal(body.ok, true);
    assert.ok(body.lines.length <= 400);
    assert.ok(Buffer.byteLength(body.lines.join('\n')) <= 64 * 1024);
    assert.match(body.lines.at(-1), /message-499/);
    assert.equal(body.truncated, true);
  });
}

test('unreadable or empty structured activity falls back to the terminal', async () => {
  for (const session of [{ provider: 'claude', path: path.join(os.homedir(), 'missing') }, sessionPath('codex', [])]) {
    const { body } = await phone({ sessionTranscript: () => session }).request('/api/transcript?id=worker');
    assert.deepEqual(body.lines, ['one', 'two']);
  }
});

test('fullscreen fallback joins cursor-positioned spans and shows one trailing status', async () => {
  const frame = (i) => `\x1b[2;1HBuild\x1b[2;7Hcompleted\x1b[3;1H⠋ Working (${i}s)\x1b[4;1H? for shortcuts`;
  const raw = '\x1b[?1049h' + Array.from({ length: 80 }, (_, i) => frame(i)).join('');
  const { body } = await phone({ transcript: () => raw }).request('/api/transcript?id=worker');
  assert.deepEqual(body.lines, ['Build completed', 'Thinking…']);
});

test('a completed Codex turn clears terminal thinking left over from the previous frame', async () => {
  const session = sessionPath('codex', [
    codex('task_started', {}, 'event_msg'),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: 'Finished' }] }),
    codex('task_complete', {}, 'event_msg')
  ]);
  const { body } = await phone({
    sessionTranscript: () => session, transcript: () => '⠋ Working (2s • esc to interrupt)'
  }).request('/api/transcript?id=worker');
  assert.deepEqual(body.lines, ['Assistant: Finished']);
});

test('the HTTP response stays within 64 KiB even when output needs JSON escaping', async () => {
  const raw = 'long line: ' + '界"\\'.repeat(30000) + '\r⠋ Thinking 2s';
  const { body } = await phone({ transcript: () => raw }).request('/api/transcript?id=worker');
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 64 * 1024);
  assert.match(body.lines[0], /^long line: /);
  assert.equal(body.lines.at(-1), 'Thinking…');
  assert.equal(body.truncated, true);
});
