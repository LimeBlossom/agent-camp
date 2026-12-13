'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const local = loadTs('src/main/localEngine.ts');
const jail = loadTs('src/main/agentJail.ts');
const { startLocalInferenceProxy } = loadTs('src/main/localInferenceProxy.ts');
const { buildPtyEnv } = loadTs('src/main/ptyEnv.ts');
const { reviewGateReason } = loadTs('src/main/harnessFfMerge.ts');
const { limitDecision } = loadTs('src/main/providerLimits.ts');

const TURTWIG = 'turtwig-mx4umf3e';

test('local-only is an explicit per-agent opt-in and does not affect other workers', () => {
  assert.equal(local.isLocalOnlyAgent({ localOnlyAgents: [TURTWIG] }, TURTWIG), true);
  assert.equal(local.isLocalOnlyAgent({ localOnlyAgents: [TURTWIG] }, 'pikachu-other'), false);
  assert.equal(local.isLocalOnlyAgent({}, TURTWIG), false);
});

test('local-only launches fail closed without opt-in, jail, supported provider, or healthy Ollama', () => {
  const allowed = { agentId: TURTWIG, optedIn: true, jailed: true, provider: 'claude', model: 'triage-local', ollamaHealthy: true };
  assert.deepEqual(local.localOnlyLaunchDecision(allowed), { ok: true });
  for (const change of [
    { optedIn: false }, { jailed: false }, { provider: 'codex' },
    { model: 'claude-opus-5-5' }, { ollamaHealthy: false }
  ]) {
    const decision = local.localOnlyLaunchDecision({ ...allowed, ...change });
    assert.equal(decision.ok, false, JSON.stringify(change));
    assert.ok(decision.reason, JSON.stringify(change));
  }
});

test('local-only launches override model switches with the local alias', () => {
  assert.deepEqual(local.localOnlySpawnArgs(['--model', 'claude-opus-5-5', '--resume', 'session']), ['--resume', 'session', '--model', 'triage-local']);
  assert.deepEqual(local.localOnlySpawnArgs(['--model=claude-sonnet-4-5']), ['--model', 'triage-local']);
});

test('retired local-only resume refusal gives the operator a logged refusal recovery path', () => {
  const { retiredLocalWorkerRefusal } = local;
  const reason = retiredLocalWorkerRefusal();
  assert.match(reason, /trial has ended/i);
  assert.match(reason, /clear this worker.s Local-only policy/i);
  assert.match(reason, /choose a supported engine/i);
  assert.match(reason, /transcript remains available to read/i);
});

test('local policy replaces Codex argv and refuses an explicit cross-provider resume', () => {
  const codex = { provider: 'codex', command: 'codex', args: ['resume', 'codex-id'], resume: true };
  const converted = local.localOnlyRecipe(codex, 'codex');
  assert.equal(converted, null, 'retired local-only state is refused instead of rewritten to a hosted launch');
  assert.equal(local.localOnlyRecipe({ ...codex, requireResume: true }, 'codex'), null);
  assert.equal(local.localOnlyRecipe({ ...codex, resumeSessionId: 'codex-id' }, 'codex'), null);
  const claude = { provider: 'claude', command: 'claude', args: ['--model=opus'], resume: true };
  assert.equal(local.localOnlyRecipe(claude, 'claude'), null, 'retired local-only state is refused');
});

test('the local jail uses only the scoped inference relay', () => {
  assert.deepEqual(jail.jailLoopbackPorts([9876], 'claude', 'http://localhost:4318', true), []);
  assert.deepEqual(jail.jailLoopbackPorts([9876], 'claude', 'http://localhost:4318'), [9876, 4318]);
  const dir = '/scratch/.jail-net/local';
  const argv = jail.jailArgv({ cwd: '/scratch/local', writable: [], readOnly: [], hidden: [],
    net: { dir, node: '/node', proxyPort: 18080, loopbackPorts: [9876], localInference: true, privateRelay: true }
  }, ['claude']);
  assert.ok(argv.join(' ').includes('--tmpfs /scratch/.jail-net --ro-bind ' + dir + ' ' + dir + ' --unshare-net'));
  assert.deepEqual(argv.slice(-4), ['18080', 'inference', '--', 'claude']);
});

test('the final local worker environment removes hosted selectors and subscription auth', () => {
  const env = buildPtyEnv({ CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_OAUTH_TOKEN: 'parent' }, '/bin', {
    CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1', CLAUDE_CODE_OAUTH_TOKEN: 'worker',
    ...local.localSpawnEnv(true)
  }, 'linux', { localOnly: true });
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:11434');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'ollama');
  assert.ok(!Object.keys(env).some((key) => key.startsWith('CLAUDE_CODE_USE_') || key === 'CLAUDE_CODE_OAUTH_TOKEN'));
});

test('stale local-only state is refused before hosted selection and absent from switch choices', () => {
  const source = indexSource();
  assert.match(source, /engine:chooseForAgent'[\s\S]*?the local-only trial has ended[\s\S]*?agentPicker\.choose\(/);
  assert.match(source, /return \{ tiers: \[a\.tier\], walk: \[\], excluded:[\s\S]*?retired local-only trial/);
  assert.match(source, /function switchChoices\([\s\S]*?isLocalOnlyAgent\(readConfig\(\), agentId\)\) return \[\]/);
});

test('disposable inference socket streams only approved Claude requests to a fake Ollama', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'camp-inference-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks)), auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
    setImmediate(() => res.end('data: second\n\n'));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const socketPath = join(dir, 'proxy.sock');
  const proxy = await startLocalInferenceProxy(socketPath, new URL('http://127.0.0.1:' + upstream.address().port));
  t.after(() => proxy.close());
  const post = (path, body, method = 'POST') => new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method, headers: { authorization: 'Bearer worker-value' } }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve([res.statusCode, body]));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  const model = { model: 'triage-local', messages: [], stream: true };
  for (const path of ['/api/tags', '/api/pull', '/api/delete', '/api/create', '/api/push', 'http://localhost:4318/v1/messages']) {
    assert.equal((await post(path, model))[0], 403, path);
  }
  assert.equal((await post('/v1/messages', model, 'PUT'))[0], 403);
  assert.equal((await post('/v1/messages', { ...model, model: 'different' }))[0], 403);
  assert.equal((await post('/v1/messages', { ...model, tools: [{ type: 'web_search_20250305', name: 'web_search' }] }))[0], 403);
  assert.equal((await post('/v1/messages', { ...model, messages: [{ content: [{ type: 'image', source: { type: 'url', url: 'http://localhost:4318' } }] }] }))[0], 403);
  const connect = await new Promise((resolve, reject) => {
    const c = net.createConnection(socketPath, () => c.write('CONNECT 127.0.0.1:11434 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'));
    let response = '';
    c.setEncoding('utf8').on('data', (chunk) => { response += chunk; });
    c.on('error', reject).on('end', () => resolve(response));
  });
  assert.match(connect, /^HTTP\/1\.1 403/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await post('/v1/messages?beta=true', { ...model, keep_alive: 0 }), [200, 'data: first\n\ndata: second\n\n']);
  assert.equal((await post('/v1/messages/count_tokens', model))[0], 200);
  assert.deepEqual(calls, [
    { url: '/v1/messages', body: model, auth: undefined },
    { url: '/v1/messages/count_tokens', body: model, auth: undefined }
  ]);
});

test('Turtwig work always waits for Boss review, independent of card approval flags', () => {
  assert.match(reviewGateReason({ id: 'ordinary', assignee: TURTWIG }, '', { localOnlyAgents: [TURTWIG] }), /approval pending/i);
  assert.equal(reviewGateReason({ id: 'ordinary', assignee: 'pikachu-other' }, '', { localOnlyAgents: [TURTWIG] }), null);
});

test('review policy follows the worker identity after reassignment and on ordinary auto-wakes', () => {
  const cfg = { localOnlyAgents: [TURTWIG] };
  assert.match(reviewGateReason({ id: 'reassigned-card', assignee: TURTWIG }, '', cfg), /approval pending/i);
  assert.match(reviewGateReason({ id: 'auto-wake-card', assignee: TURTWIG, status: 'todo' }, '', cfg), /approval pending/i);
  assert.match(reviewGateReason({ id: 'worker-branch', assignee: 'pikachu-other' }, '', cfg, TURTWIG), /approval pending/i);
});

test('limitBeat never switches a local-only worker off local onto a hosted engine', () => {
  const cfg = { localOnlyAgents: [TURTWIG] };
  const cands = [{ engine: 'claude', blocked: false }, { engine: 'local', blocked: false }];
  const pick = { index: 0 };
  const map = {};
  const now = Date.now();

  const normalCanSwitch = local.allowLimitSwitch(cfg, 'pikachu-other', true);
  assert.equal(normalCanSwitch, true);
  assert.deepEqual(limitDecision('local', cands, pick, map, now, normalCanSwitch), { kind: 'ok' },
    'no supported path switches an agent to or from the retired local engine');

  const localCanSwitch = local.allowLimitSwitch(cfg, TURTWIG, true);
  assert.equal(localCanSwitch, false);
  assert.deepEqual(limitDecision('local', cands, pick, map, now, localCanSwitch), { kind: 'ok' },
    'local-only worker stays on local and never switches to hosted Claude');
});

