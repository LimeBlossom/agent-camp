'use strict';
/** A headless (Agent SDK) wake's message stream is kept per agent in a bounded buffer, exposed over IPC and drawn in the agent detail view. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const { SdkTranscriptBuffer, SDK_TRANSCRIPT_MAX_ENTRIES, SDK_TRANSCRIPT_TEXT_MAX } = loadTs('src/shared/sdkTranscript.ts');
const { parseWorkerEvent } = loadTs('src/main/agentSdkWorker.ts');
const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');

test('events become entries: reply text, tool call with detail, tool result with error flag; turn/session/context are not shown', () => {
  const b = new SdkTranscriptBuffer();
  b.append('a', { t: 'session', sessionId: 's' }, 1);
  b.append('a', { t: 'turn', ctx: 5 }, 2);
  b.append('a', { t: 'text', text: 'Looking.' }, 3);
  b.append('a', { t: 'tool', name: 'Bash', detail: 'npm test' }, 4);
  b.append('a', { t: 'result', text: 'ok', isError: false }, 5);
  b.append('a', { t: 'result', text: 'boom', isError: true }, 6);
  assert.deepEqual(b.entries('a').map(({ seq, ...e }) => e), [
    { kind: 'text', text: 'Looking.', at: 3 },
    { kind: 'tool', name: 'Bash', text: 'npm test', at: 4 },
    { kind: 'result', text: 'ok', isError: false, at: 5 },
    { kind: 'result', text: 'boom', isError: true, at: 6 }
  ]);
  assert.deepEqual(b.entries('other'), []);
});

test('the buffer is bounded per agent (oldest dropped) and each entry is truncated', () => {
  const b = new SdkTranscriptBuffer();
  for (let i = 0; i < SDK_TRANSCRIPT_MAX_ENTRIES + 30; i++) b.append('a', { t: 'text', text: 'm' + i }, i);
  b.append('b', { t: 'text', text: 'x'.repeat(SDK_TRANSCRIPT_TEXT_MAX * 3) }, 1);
  const a = b.entries('a');
  assert.equal(a.length, SDK_TRANSCRIPT_MAX_ENTRIES);
  assert.equal(a[0].text, 'm30');
  const clipped = b.entries('b')[0].text;
  assert.ok(clipped.length <= SDK_TRANSCRIPT_TEXT_MAX + 3 && clipped.endsWith('...'));
});

test('a new wake clears the previous transcript; entries are copies', () => {
  const b = new SdkTranscriptBuffer();
  b.append('a', { t: 'text', text: 'old' }, 1);
  b.entries('a')[0].text = 'mutated';
  assert.equal(b.entries('a')[0].text, 'old');
  b.reset('a');
  assert.deepEqual(b.entries('a'), []);
});

test('the runner event for a tool result parses', () => {
  assert.deepEqual(parseWorkerEvent('WORKER_EVENT ' + JSON.stringify({ t: 'result', text: 'done', isError: true })), { t: 'result', text: 'done', isError: true });
  assert.deepEqual(parseWorkerEvent('WORKER_EVENT ' + JSON.stringify({ t: 'result', text: 'done' })), { t: 'result', text: 'done', isError: false });
});

const KEY = 'sk-ant-promo-secret-555444333';
const TOOL_RESULT_MAX = 1500;
const TOOL_INPUT_MAX = 300;
const TOOL_DETAIL_MAX = 200;
/** Runs the real runner against a fake SDK that yields the given messages; returns the WORKER_EVENT objects. */
function runStream(t, messages) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sdk-tr-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sdkDir = path.join(base, 'sdk');
  const pkg = path.join(sdkDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(sdkDir, 'package.json'), '{"name":"h"}');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: '0.0.1', type: 'module', exports: './index.mjs' }));
  fs.writeFileSync(path.join(pkg, 'index.mjs'), `export async function* query() { for (const m of ${JSON.stringify(messages)}) yield m; yield { type: 'result', subtype: 'success', is_error: false, session_id: 's', result: 'ok', num_turns: 1, total_cost_usd: 0, usage: {} }; }`);
  const payload = path.join(base, 'payload.json');
  fs.writeFileSync(payload, JSON.stringify({ agentId: 'grookey', wake: 'todo', cwd: base, homeDir: path.join(base, 'home'), prompt: 'go' }));
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'resources', 'agent-sdk-worker-runner.mjs'), payload, sdkDir], {
    encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL',
    env: { PATH: process.env.PATH, ...(process.env.ELECTRON_RUN_AS_NODE === undefined ? {} : { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE }), CAMP_CONSOLE_KEY: KEY }
  });
  const lines = r.stdout.split('\n').filter((l) => l.startsWith('WORKER_EVENT '));
  return { raw: r.stdout, events: lines.map((l) => JSON.parse(l.slice('WORKER_EVENT '.length))) };
}
const userResult = (text, parent) => ({ type: 'user', ...(parent ? { parent_tool_use_id: parent } : {}), message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: [{ type: 'text', text }] }] } });

test('a key straddling the result clip boundary is redacted before clipping, so no fragment leaks', (t) => {
  const text = 'x'.repeat(TOOL_RESULT_MAX - 10) + KEY + ' tail';
  const { raw, events } = runStream(t, [userResult(text)]);
  assert.ok(!raw.includes(KEY.slice(0, 8)), 'a key fragment reached the stream');
  const res = events.find((e) => e.t === 'result');
  assert.ok(res.text.includes('[key]'));
  assert.ok(res.text.length <= TOOL_RESULT_MAX);
});

test('a key straddling the tool input clip boundary leaves no fragment either', (t) => {
  const input = { zzz: 'y'.repeat(TOOL_INPUT_MAX - 18) + KEY };
  const { raw, events } = runStream(t, [{ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input }] } }]);
  assert.ok(!raw.includes(KEY.slice(0, 8)), 'a key fragment reached the stream');
  assert.ok(events.find((e) => e.t === 'tool').input.length <= TOOL_INPUT_MAX);
});

test('a key straddling the tool detail clip boundary leaves no fragment in detail', (t) => {
  const input = { command: 'y'.repeat(TOOL_DETAIL_MAX - 18) + KEY };
  const { raw, events } = runStream(t, [{ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input }] } }]);
  assert.ok(!raw.includes(KEY.slice(0, 8)), 'a key fragment reached the stream');
  assert.ok(events.find((e) => e.t === 'tool').detail.length <= TOOL_DETAIL_MAX);
});

test('a subagent emits its tool call, its text and its tool result together', (t) => {
  const { events } = runStream(t, [
    { type: 'assistant', parent_tool_use_id: 'p1', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.ts' } }] } },
    userResult('contents of a.ts', 'p1')
  ]);
  assert.deepEqual(events.filter((e) => e.t === 'tool' || e.t === 'result').map((e) => e.t), ['tool', 'result']);
});

const todo = { id: 't1', assignee: 'a', status: 'doing', kind: 'code', sendBacks: 0 };
const schedWith = (over = {}) => new AgentSdkScheduler({ enrolled: () => ['a'], tasks: () => [todo], inbox: () => [], cwdOf: () => '/wt', prompt: () => 'p', now: () => 42, wake: async () => ({}), pane: () => {}, log: () => {}, ...over });
const tick = () => new Promise((r) => setImmediate(r));
/** A wake that streams the given texts then blocks until released; returns the running tick and the release. */
function blockingWake(s, texts) {
  let release;
  const gate = new Promise((r) => { release = r; });
  s.deps.wake = async () => { for (const x of texts) s.noteEvent('a', { t: 'text', text: x }); await gate; return { ok: true, exit: 'ok', turns: 1 }; };
  return { run: s.tick(), release };
}

test('events outside a wake are dropped; a wake streams into the transcript; a new wake resets it', async () => {
  const s = schedWith();
  s.noteEvent('a', { t: 'text', text: 'stray' });
  assert.deepEqual(s.transcriptOf('a'), [], 'an event with no wake running must be dropped');
  const w1 = blockingWake(s, ['w1']);
  await tick();
  assert.deepEqual(s.transcriptOf('a').map((e) => e.text), ['w1']);
  w1.release(); await w1.run;
  s.noteEvent('a', { t: 'text', text: 'late' });
  assert.deepEqual(s.transcriptOf('a').map((e) => e.text), ['w1'], 'after the wake ends the transcript stays but takes no more');
  s.deps.tasks = () => [{ ...todo, id: 't2' }];
  const w2 = blockingWake(s, ['w2']);
  await tick();
  assert.deepEqual(s.transcriptOf('a').map((e) => e.text), ['w2'], 'the new wake replaced the old transcript');
  w2.release(); await w2.run;
});

test('removing an agent from the roster clears its transcript on the next tick', async () => {
  let enrolled = ['a'];
  const s = schedWith({ enrolled: () => enrolled });
  const w = blockingWake(s, ['hi']);
  await tick(); w.release(); await w.run;
  assert.equal(s.transcriptOf('a').length, 1);
  enrolled = [];
  await s.tick();
  assert.deepEqual(s.transcriptOf('a'), []);
});

test('entries carry a monotonic seq that keeps rising once the buffer is capped (autoscroll key)', () => {
  const b = new SdkTranscriptBuffer();
  for (let i = 0; i < SDK_TRANSCRIPT_MAX_ENTRIES; i++) b.append('a', { t: 'text', text: 'm' + i }, i);
  const before = b.entries('a').at(-1).seq;
  b.append('a', { t: 'text', text: 'more' }, 1);
  const after = b.entries('a');
  assert.equal(after.length, SDK_TRANSCRIPT_MAX_ENTRIES);
  assert.ok(after.at(-1).seq > before);
});

/** Renders SdkTranscriptView with a minimal hook runtime (no DOM in this repo): hooks run for real, the scroll box is a fake element. */
const rt = { slots: [], cursor: 0, effects: [] };
const hooks = {
  useState: (init) => {
    const i = rt.cursor++;
    if (!(i in rt.slots)) rt.slots[i] = { v: init };
    return [rt.slots[i].v, (v) => { rt.slots[i].v = v; }];
  },
  useRef: (init) => { const i = rt.cursor++; if (!(i in rt.slots)) rt.slots[i] = { current: init }; return rt.slots[i]; },
  useEffect: (fn, deps) => {
    const i = rt.cursor++;
    const prev = rt.slots[i];
    if (prev && deps && prev.deps.length === deps.length && prev.deps.every((d, k) => Object.is(d, deps[k]))) return;
    rt.slots[i] = { deps };
    rt.effects.push(() => { rt.slots[i].cleanup = fn(); });
  }
};
async function renderTranscript(pulls) {
  const Module = require('node:module');
  rt.slots = []; rt.cursor = 0; rt.effects = [];
  const realLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'react') return { ...hooks, createElement: (type, props, ...children) => ({ type, props: { ...props, children }, ref: props && props.ref }) };
    if (request === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props, ref: props.ref }), jsxs: (type, props) => ({ type, props, ref: props.ref }) };
    if (request === 'react-i18next') return { useTranslation: () => ({ t: (k) => k }) };
    return realLoad.call(this, request, ...rest);
  };
  let SdkTranscriptView;
  try { ({ SdkTranscriptView } = loadTs('src/renderer/src/components/SdkTranscriptView.tsx')); } finally { Module._load = realLoad; }
  const pageCalls = [];
  const box = { scrollTop: 0, scrollHeight: 0 };
  const prevWindow = globalThis.window;
  const prevReact = globalThis.React;
  const prevInterval = [globalThis.setInterval, globalThis.clearInterval];
  let poll = null;
  globalThis.setInterval = (fn) => { poll = fn; return 1; };
  globalThis.clearInterval = () => {};
  globalThis.React = { createElement: (type, props, ...children) => ({ type, props: { ...props, children }, ref: props && props.ref }) };
  const queue = [...pulls];
  globalThis.window = { cth: { agentSdkTranscript: async () => queue.shift() }, scrollTo: (...a) => pageCalls.push(a), scrollBy: (...a) => pageCalls.push(a) };
  const findBoxRef = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (node.ref && typeof node.ref === 'object') return node.ref;
    const kids = node.props && node.props.children;
    for (const k of [].concat(kids ?? [])) { const r = findBoxRef(k); if (r) return r; }
    return null;
  };
  const render = () => { rt.cursor = 0; rt.effects = []; const tree = SdkTranscriptView({ agentId: 'a', active: true }); const ref = findBoxRef(tree); if (ref) ref.current = box; rt.effects.forEach((f) => f()); return tree; };
  const flush = () => new Promise((r) => setImmediate(r));
  try {
    render();
    const steps = [];
    for (let n = 0; n < pulls.length; n++) {
      if (n > 0) poll();
      await flush();
      box.scrollHeight = 1000 * (n + 1);
      box.scrollTop = 0;
      render();
      steps.push({ scrollTop: box.scrollTop, height: box.scrollHeight });
    }
    return { steps, pageCalls };
  } finally { globalThis.window = prevWindow; globalThis.React = prevReact; [globalThis.setInterval, globalThis.clearInterval] = prevInterval; }
}

test('the view scrolls its own box to the newest entry and leaves the page scroll alone', async () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ kind: 'text', text: 'm' + i, at: i, seq: i + 1 }));
  // Third pull: same newest seq (buffer capped, rows shifted) still must not break; fourth: newer seq scrolls again.
  const { steps, pageCalls } = await renderTranscript([mk(3), mk(5)]);
  assert.deepEqual(steps.map((s) => s.scrollTop), steps.map((s) => s.height));
  assert.equal(steps[0].scrollTop, 1000);
  assert.equal(steps[1].scrollTop, 2000);
  assert.deepEqual(pageCalls, []);
});

test('an unchanged newest entry does not re-scroll the box (the user can read back)', async () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ kind: 'text', text: 'm' + i, at: i, seq: i + 1 }));
  const { steps } = await renderTranscript([mk(3), mk(3)]);
  assert.equal(steps[0].scrollTop, 1000);
  assert.equal(steps[1].scrollTop, 0);
});

test('zh-CN transcript strings are translated, not copies of the English', () => {
  const zh = JSON.parse(read('src/renderer/src/i18n/locales/zh-CN.json')).sdkAgent;
  const en = JSON.parse(read('src/renderer/src/i18n/locales/en.json')).sdkAgent;
  for (const k of ['transcriptTitle', 'transcriptEmpty']) {
    assert.notEqual(zh[k], en[k]);
    assert.match(zh[k], /[\u4e00-\u9fff]/);
  }
});

test('the transcript is wired: IPC handler, preload bridge, and the detail view renders it for an SDK worker', () => {
  assert.match(indexSource(), /ipcMain\.handle\('agent-sdk:transcript'[^\n]*transcriptOf/);
  assert.match(read('src/preload/index.ts'), /agentSdkTranscript[^\n]*'agent-sdk:transcript'/);
  assert.match(read('src/renderer/src/components/AgentDetailPanel.tsx'), /sdk\.isSdk[\s\S]*<SdkTranscriptView/);
  assert.match(read('src/renderer/src/components/SdkTranscriptView.tsx'), /agentSdkTranscript/);
});

test('a removed agent\'s transcript is dropped even when tick returns early on a reserve refusal', async () => {
  const s = schedWith();
  const w = blockingWake(s, ['gone']);
  await tick();
  w.release(); await w.run;
  assert.equal(s.transcriptOf('a').length, 1);
  s.deps.enrolled = () => [];
  s.deps.reserveRefusal = () => 'reserve';
  await s.tick();
  assert.deepEqual(s.transcriptOf('a'), []);
});

test('a removed agent\'s transcript is dropped on the idle-stateVersion early return', async () => {
  const s = schedWith({ stateVersion: () => 7 });
  const w = blockingWake(s, ['gone']);
  await tick();
  w.release(); await w.run;
  await s.tick(); // nothing left to do: idle at version 7
  assert.equal(s.transcriptOf('a').length, 1);
  s.deps.enrolled = () => [];
  await s.tick(); // same version: early return
  assert.deepEqual(s.transcriptOf('a'), []);
});
