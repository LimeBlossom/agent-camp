'use strict';

/**
 * A headless (Agent SDK) worker shows its current action and progress on the phone floor, as a PTY worker does.
 * The runner's WORKER_EVENT stream (tool calls, assistant turns) reaches the phone payload while a wake runs,
 * and the last wake's outcome shows when idle. Chain tested end to end: engine stream -> scheduler -> snapshot -> phone.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const { AgentSdkWorkerEngine, parseWorkerEvent } = loadTs('src/main/agentSdkWorker.ts');
const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');
const { sdkStateSnapshot, sdkRowFacts, sdkRowLine, toolLabel } = loadTs('src/shared/sdkAgentView.ts');
const { phoneSnapshot } = loadTs('src/main/phone.ts');

const RUNNER = path.join(__dirname, '..', 'resources', 'agent-sdk-worker-runner.mjs');
const EVENT_PREFIX = 'WORKER_EVENT ';
const SQUIRTLE = 'squirtle-mx8ikxoy';
const CARD = 'card-1';
const NOW = Date.parse('2026-12-05T01:00:00Z');

const event = (obj) => `WORKER_EVENT ${JSON.stringify(obj)}`;
const usage = (over = {}) => `CREDITS_USAGE ${JSON.stringify({ cost_usd: 0.05, num_turns: 2, session_id: 's1', ...over })}`;

/** Runs one headless wake through the real engine and scheduler. `mid` sees the phone payload while the wake runs. */
async function runWake(mid, { detail = 'run the suite' } = {}) {
  let scheduler = null;
  const phoneNow = () => phoneSnapshot({
    token: () => 't', state: () => ({ agents: [], restorableAgents: [{ id: SQUIRTLE, name: 'Squirtle', character: 'squirtle' }] }),
    tasks: () => ({ tasks: [] }), patchTask: () => false, sendToGod: () => {}, enqueue: () => false,
    sdk: () => sdkStateSnapshot([SQUIRTLE], scheduler, NOW + 1000, 600_000)
  }, 'build');
  const engine = new AgentSdkWorkerEngine({
    hasKey: () => true, runnerScript: () => '/r.mjs', sdkDir: () => '/sdk', agentHome: () => '/h', scratchRoot: () => '/s',
    runCamp: async (_script, _args, _t, _job, opts) => {
      const emit = (line) => opts.onData(line + '\n');
      emit(event({ t: 'session', sessionId: 's1' }));
      emit(event({ t: 'turn' }));
      emit(event({ t: 'tool', name: 'Bash', input: JSON.stringify({ description: detail, command: 'npm test' }), detail }));
      await mid(phoneNow);
      emit(event({ t: 'turn' }));
      emit(event({ t: 'text', text: 'Suite is green.' }));
      emit(event({ t: 'tool', name: 'Bash', input: JSON.stringify({ command: 'hive outbox --to boss' }), detail: 'hive outbox --to boss' }));
      emit(usage());
      return { ok: true, stdout: usage() };
    },
    writePayload: () => {}, removePayload: () => {}, getSession: () => undefined, recordSession: () => {},
    pane: () => {}, log: () => {},
    event: (id, ev) => scheduler.noteEvent(id, ev)
  });
  scheduler = new AgentSdkScheduler({
    enrolled: () => [SQUIRTLE],
    tasks: () => [{ id: CARD, assignee: SQUIRTLE, status: 'doing', kind: 'code', sendBacks: 0 }],
    inbox: () => [],
    cwdOf: () => '/wt',
    prompt: () => 'wake prompt',
    wake: (req) => engine.wake(req),
    pane: () => {},
    log: () => {},
    now: () => NOW
  });
  await scheduler.tick();
  return { scheduler, phoneNow };
}

test('a running SDK wake shows its latest tool call as the current action, with card, wake kind and turns', async () => {
  let seen = null;
  await runWake(async (phoneNow) => { seen = phoneNow(); });
  const a = seen.agents.find((x) => x.id === SQUIRTLE);
  assert.ok(a, 'Squirtle is on the phone agent list');
  assert.equal(a.status, 'working');
  assert.equal(a.action, 'Bash: run the suite');
  assert.match(a.progress, /doing/);
  assert.match(a.progress, /card-1/);
  assert.match(a.progress, /turn 1\b/);
});

test('when idle the phone row shows the last wake outcome: done, its card and turns, not a blank', async () => {
  const { phoneNow } = await runWake(async () => {});
  const a = phoneNow().agents.find((x) => x.id === SQUIRTLE);
  assert.equal(a.status, 'idle');
  assert.equal(a.action, '');
  assert.match(a.progress, /last wake: done/);
  assert.match(a.progress, /card-1/);
  assert.match(a.progress, /2 turns/);
});

test('parseWorkerEvent reads a runner event line and ignores anything else', () => {
  assert.deepEqual(parseWorkerEvent('WORKER_EVENT {"t":"turn"}'), { t: 'turn' });
  assert.equal(parseWorkerEvent('CREDITS_USAGE {}'), null);
  assert.equal(parseWorkerEvent('WORKER_EVENT {not json'), null);
});

/** Runs the real runner against a fake SDK that yields the given messages; returns its WORKER_EVENT objects. */
function runRunner(t, messages) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sdk-progress-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sdkDir = path.join(base, 'sdk');
  const pkg = path.join(sdkDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(sdkDir, 'package.json'), '{"name":"h"}');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: '0.0.1', type: 'module', exports: './index.mjs' }));
  fs.writeFileSync(path.join(pkg, 'index.mjs'), `export async function* query() { for (const m of ${JSON.stringify(messages)}) yield m; }\n`);
  const file = path.join(base, 'payload.json');
  fs.writeFileSync(file, JSON.stringify({ agentId: SQUIRTLE, wake: 'doing', cwd: base, homeDir: path.join(base, 'home'), prompt: 'do the card' }));
  const r = spawnSync(process.execPath, [RUNNER, file, sdkDir], {
    encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
    env: { PATH: process.env.PATH, CAMP_CONSOLE_KEY: 'sk-test-key-for-progress' }
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split('\n').filter((l) => l.startsWith(EVENT_PREFIX)).map((l) => JSON.parse(l.slice(EVENT_PREFIX.length)));
}

test('the runner counts a turn per top-level assistant message, not per subagent message', (t) => {
  const events = runRunner(t, [
    { type: 'assistant', session_id: 's1', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', name: 'Bash', input: { description: 'run the suite' } }] } },
    { type: 'assistant', session_id: 's1', parent_tool_use_id: 'toolu_sub', message: { content: [{ type: 'text', text: 'subagent note' }] } },
    { type: 'assistant', session_id: 's1', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Suite is green.' }] } },
    { type: 'result', subtype: 'success', is_error: false, session_id: 's1', result: 'ok', num_turns: 2, total_cost_usd: 0.01, usage: {} }
  ]);
  assert.equal(events.filter((e) => e.t === 'turn').length, 2);
  assert.deepEqual(events.find((e) => e.t === 'tool'), { t: 'tool', name: 'Bash', input: '{"description":"run the suite"}', detail: 'run the suite' });
});

test('a message with parent_tool_use_id absent or empty counts as a top-level turn', (t) => {
  const events = runRunner(t, [
    { type: 'assistant', session_id: 's1', message: { content: [{ type: 'text', text: 'no parent field' }] } },
    { type: 'assistant', session_id: 's1', parent_tool_use_id: '', message: { content: [{ type: 'text', text: 'empty parent' }] } },
    { type: 'assistant', session_id: 's1', parent_tool_use_id: 'toolu_sub', message: { content: [{ type: 'text', text: 'subagent' }] } },
    { type: 'result', subtype: 'success', is_error: false, session_id: 's1', result: 'ok', num_turns: 2, total_cost_usd: 0.01, usage: {} }
  ]);
  assert.equal(events.filter((e) => e.t === 'turn').length, 2);
});

// The secret in each shape and the text that must survive around it.
const REDACTION_CASES = [
  ['Authorization: "Bearer abc123SECRET"', 'abc123SECRET'],
  ['curl --token "abc123SECRET" x', 'abc123SECRET'],
  ["curl --token='abc123SECRET' x", 'abc123SECRET'],
  ["curl -H 'X-Api-Key: abc123SECRET' x", 'abc123SECRET'],
  ['AWS_SECRET_ACCESS_KEY=abc123SECRET aws s3 ls', 'abc123SECRET'],
  ['ACCESS_KEY_SECRET=abc123SECRET run', 'abc123SECRET'],
  ['GITHUB_TOKEN=abc123SECRET gh pr list', 'abc123SECRET'],
  ['git clone https://user:abc123SECRET@github.com/o/r.git', 'abc123SECRET'],
  ['echo AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
  ['echo eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEF123_-sig', 'eyJhbGciOiJIUzI1NiJ9'],
  ['echo sk-abcdefgh12345678', 'sk-abcdefgh12345678'],
  ['echo ghp_abcdefgh12345678', 'ghp_abcdefgh12345678'],
  ['echo xoxb-abcdefgh12345678', 'xoxb-abcdefgh12345678'],
  ['run password=abc123SECRET&x=1', 'abc123SECRET'],
  ['run api_key: abc123SECRET', 'abc123SECRET']
];
for (const [input, secret] of REDACTION_CASES) {
  test(`redacts ${input}`, () => {
    const label = toolLabel('Bash', input);
    assert.ok(!label.includes(secret), label);
    assert.match(label, /\[redacted\]/);
    assert.ok(label.startsWith('Bash: '));
  });
}

test('a secret in a tool detail is redacted before it reaches the phone action', async () => {
  let seen = null;
  await runWake(async (phoneNow) => { seen = phoneNow(); }, { detail: 'curl -H "Authorization: Bearer abc123def456" --token xyz789 ./deploy.sh' });
  const a = seen.agents.find((x) => x.id === SQUIRTLE);
  assert.match(a.action, /^Bash: curl -H "Authorization: Bearer \[redacted\]" --token \[redacted\]/);
  assert.doesNotMatch(a.action, /abc123def456|xyz789/);
});

test('a stalled wake shows the stalled headline and the row says so', () => {
  const snap = sdkStateSnapshot([SQUIRTLE], {
    isRunning: () => true, lastStreamAt: () => NOW - 700_000, queuedMessageIds: () => [],
    progressOf: () => ({ wake: 'todo', cardId: CARD, turns: 3, current: null })
  }, NOW, 600_000);
  const row = sdkRowFacts(SQUIRTLE, snap);
  assert.equal(row.running, true);
  assert.equal(row.stalled, true);
  assert.equal(row.headline, 'headless wake STALLED');
  assert.equal(sdkRowLine(row), 'headless wake STALLED · todo · card-1 · turn 3');
});

test('a running wake with no step yet shows that it is running, with its progress', () => {
  const snap = sdkStateSnapshot([SQUIRTLE], {
    isRunning: () => true, lastStreamAt: () => NOW, queuedMessageIds: () => [],
    progressOf: () => ({ wake: 'doing', cardId: CARD, turns: 0, current: null })
  }, NOW, 600_000);
  const row = sdkRowFacts(SQUIRTLE, snap);
  assert.equal(row.headline, 'headless wake running');
  assert.equal(row.since, null);
  assert.equal(sdkRowLine(row), 'headless wake running · doing · card-1 · turn 0');
});

test('a step label is clipped to 120 characters of detail, with an ellipsis', () => {
  const label = toolLabel('Bash', 'x'.repeat(300));
  const detail = label.slice('Bash: '.length);
  assert.equal(detail.length, 120);
  assert.ok(detail.endsWith('...'));
});

test('a wake that throws records its outcome as an error with no turns and the card it was working', async () => {
  const scheduler = new AgentSdkScheduler({
    enrolled: () => [SQUIRTLE],
    tasks: () => [{ id: CARD, assignee: SQUIRTLE, status: 'doing', kind: 'code', sendBacks: 0 }],
    inbox: () => [], cwdOf: () => '/wt', prompt: () => 'wake prompt',
    wake: async () => { throw new Error('spawn failed'); },
    pane: () => {}, log: () => {}, now: () => NOW
  });
  await scheduler.tick();
  assert.equal(scheduler.isRunning(SQUIRTLE), false);
  assert.equal(scheduler.progressOf(SQUIRTLE), undefined);
  assert.deepEqual(scheduler.lastOutcomeOf(SQUIRTLE), { exit: 'error', cardId: CARD, turns: 0, costUsd: null, at: NOW });
});

// Benign flags whose names contain a credential word but are not credentials: they pass through unmasked.
const BENIGN_CASES = [
  ['curl --max-tokens 100 x', '100'],
  ['tool --token-limit 5 x', '5'],
  ['tool --no-credential-check foo x', 'foo'],
  ['tool --tokens 7 x', '7']
];
for (const [input, kept] of BENIGN_CASES) {
  test(`keeps benign ${input}`, () => {
    const label = toolLabel('Bash', input);
    assert.ok(label.includes(kept), label);
    assert.ok(!label.includes('[redacted]'), label);
  });
}
