'use strict';
const { indexSource } = require('../test-support/main-source.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const { createServer: createSocketServer } = require('node:net');
const { createServer: createHttpServer } = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
const electronBin = require('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const claudeHelper = loadTs('src/main/claudeHelper.ts');
const { isLimitText, claudeLimitHit, codexLimitHit } = loadTs('src/main/providerLimits.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

const repoRoot = path.resolve(__dirname, '..');

/** A synthetic ChatGPT login (fake tokens, no real credential) in a Codex home the fixture owns. */
function writeLogin(home, plan) {
  const claims = Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_plan_type: plan, chatgpt_account_id: 'fixture' }
  })).toString('base64url');
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt', last_refresh: new Date().toISOString(),
    tokens: {
      id_token: `eyJhbGciOiJub25lIn0.${claims}.fixture`, account_id: 'fixture',
      access_token: 'fake-auth-secret', refresh_token: 'fake-refresh-secret'
    }
  }));
}

function runMcpSession(bin, args, env, requests, cwd = path.dirname(args[0])) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`MCP server timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 15_000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const responses = stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      resolve({ code, signal, stdout, stderr, responses });
    });
    for (const req of requests) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...req })}\n`);
    }
    child.stdin.end();
  });
}

async function buildHelperMcpBundle(outDir) {
  const { resolveConfig } = await import('electron-vite');
  const { build } = await import('vite');
  const resolved = await resolveConfig(
    { root: repoRoot, configFile: path.join(repoRoot, 'electron.vite.config.ts') },
    'build',
    'production'
  );
  const mainCfg = resolved.config?.main;
  assert.ok(mainCfg, 'electron.vite.config.ts must resolve a main build config');
  const plugins = (mainCfg.plugins ?? []).filter((p) => !(p && typeof p === 'object' && p.name === 'copy-main-cjs-sidecars'));
  await build({
    ...mainCfg,
    configFile: false,
    logLevel: 'silent',
    plugins,
    build: { ...mainCfg.build, outDir, emptyOutDir: true }
  });
  return path.join(outDir, 'claudeHelperMcpServer.js');
}

function writeShim(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return file;
}

// --- 1. Limit text & candidate selection ---

test('isLimitText keeps shared PTY quota detection narrow and excludes helper-only weekly/daily phrases', () => {
  assert.equal(isLimitText("You've hit your weekly limit"), false);
  assert.equal(isLimitText('You’ve hit your weekly limit · resets Dec 5'), false);
  assert.equal(isLimitText("You've hit your daily limit"), false);
  assert.equal(isLimitText("You've hit your session limit"), false);
  assert.equal(isLimitText("You've hit your 5-hour limit"), false);
  assert.equal(isLimitText("You've hit your usage limit"), true);
});

test('quoted weekly/daily refusal phrases do not poison shared PTY quota detection', () => {
  const claudeTranscript = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-03T12:00:00Z',
    message: { content: [{ type: 'text', text: "The helper said: You've hit your weekly limit" }] }
  });
  assert.equal(claudeLimitHit(claudeTranscript), null);

  const codexRollout = JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-12-03T12:00:00Z',
    payload: { type: 'task_complete', error: { message: "Quoted: You've hit your weekly limit" } }
  });
  assert.equal(codexLimitHit(codexRollout), null);
});

test('helperCandidatesFromWalk leaves read unavailable when only general-shell providers remain', () => {
  assert.equal(typeof claudeHelper.helperCandidatesFromWalk, 'function', 'helperCandidatesFromWalk must be exported');
  const walk = [
    { entry: { provider: 'claude', model: 'claude-sonnet-5-5' } },
    { entry: { provider: 'antigravity', model: 'gemini-3-pro' } },
    { entry: { provider: 'codex', model: 'gpt-6.3-astra' } }
  ];
  const exhausted = claudeHelper.helperCandidatesFromWalk(walk, {
    isAvailable: (e) => e.provider !== 'claude'
  });
  assert.deepEqual(exhausted, []);
});

test('read selects a verified Codex fallback from the eligible Camp walk', () => {
  const claude = { provider: 'claude', model: 'claude-sonnet-5-5' };
  const codex = { provider: 'codex', model: 'gpt-6.3-astra' };
  const walk = [codex, claude].map((entry) => ({ entry }));
  const fallback = { ...codex, capability: 'inspection-v1' };
  const options = { mode: 'read', codexReadReady: true, isAvailable: () => true };
  assert.deepEqual(claudeHelper.helperCandidatesFromWalk(walk, options), [claude, fallback]);
  assert.deepEqual(claudeHelper.helperCandidatesFromWalk(walk, {
    ...options, isAvailable: (entry) => entry.provider === 'codex'
  }), [fallback]);
  assert.deepEqual(claudeHelper.helperCandidatesFromWalk(walk, { ...options, mode: 'run' }), [claude]);
  assert.deepEqual(claudeHelper.helperCandidatesFromWalk(walk, { ...options, localOnly: true, localHealthy: false }), []);
});

test('helper planner reports bounded per-gate exclusions and verified fallback eligibility', () => {
  const walk = [
    { entry: { provider: 'claude', model: 'claude-sonnet-5-5' } },
    { entry: { provider: 'codex', model: 'gpt-6.3-astra' } },
    { entry: { provider: 'antigravity', model: 'gemini-3-pro' } }
  ];
  const cases = [
    { name: 'Claude unavailable, eligible Codex fallback', options: { mode: 'read', codexReadReady: true, availability: { claude: 'cli_missing' } }, candidates: ['codex'], reasons: ['claude_cli_unavailable'] },
    { name: 'Claude quota/policy exclusion, Codex inspection unsupported', options: { mode: 'read', codexReadReady: false, availability: { claude: 'quota_or_policy' } }, candidates: [], reasons: ['claude_unavailable', 'codex_inspection_unavailable'] },
    { name: 'Claude run sandbox exclusion, Codex run unsupported', options: { mode: 'run', claudeRunReady: false, availability: { claude: 'available' } }, candidates: [], reasons: ['claude_run_sandbox_unavailable', 'codex_run_mode_unsupported'] }
  ];
  for (const row of cases) {
    const plan = claudeHelper.planHelperCandidatesFromWalk(walk, {
      ...row.options,
      isAvailable: (entry) => !(entry.provider === 'claude' && row.options.availability?.claude !== 'available')
        && !(entry.provider === 'claude' && row.options.claudeRunReady === false)
    });
    assert.deepEqual(plan.candidates.map((c) => c.provider), row.candidates, row.name);
    assert.deepEqual(plan.reasonCodes, row.reasons, row.name);
    assert.ok(plan.reasonCodes.length <= 8, 'diagnostics are bounded');
    assert.ok(plan.reasonCodes.every((code) => /^[a-z_]{1,48}$/.test(code)), 'diagnostics contain codes only');
  }
});

test('helperCandidatesFromWalk enforces localOnly restriction', () => {
  assert.equal(typeof claudeHelper.helperCandidatesFromWalk, 'function');
  const walk = [
    { entry: { provider: 'claude', model: 'claude-sonnet-5-5' } },
    { entry: { provider: 'codex', model: 'gpt-6.3-astra' } }
  ];
  const localOk = claudeHelper.helperCandidatesFromWalk(walk, {
    localOnly: true,
    localHealthy: true,
    isAvailable: () => true
  });
  assert.deepEqual(localOk, [{ provider: 'claude', model: 'triage-local', local: true }]);

  const localDown = claudeHelper.helperCandidatesFromWalk(walk, {
    localOnly: true,
    localHealthy: false,
    isAvailable: () => true
  });
  assert.deepEqual(localDown, []);
});

// --- 2. Tool-boundary coverage ---

test('Claude read mode registers only inspection tools and explicitly denies Bash', () => {
  const { command, args } = claudeHelper.claudeHelperArgv({ task: 'inspect tests', mode: 'read' });
  assert.equal(command, 'claude');
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'Read,Grep,Glob');
  assert.ok(args[args.indexOf('--disallowedTools') + 1].split(',').includes('Bash'));
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.deepEqual(JSON.parse(args[args.indexOf('--mcp-config') + 1]), { mcpServers: {} });
  assert.equal(args.at(-1), 'inspect tests');
});

test('helperCandidatesFromWalk filters Codex from run mode and reports capability limitation', () => {
  const walk = [
    { entry: { provider: 'claude', model: 'claude-sonnet-5-5' } },
    { entry: { provider: 'codex', model: 'gpt-6.3-astra' } }
  ];
  const runAll = claudeHelper.helperCandidatesFromWalk(walk, {
    isAvailable: () => true
  });
  assert.deepEqual(runAll, [{ provider: 'claude', model: 'claude-sonnet-5-5' }]);

  const runNoClaude = claudeHelper.helperCandidatesFromWalk(walk, {
    isAvailable: (e) => e.provider !== 'claude'
  });
  assert.deepEqual(runNoClaude, []);
});

test('handleHelperMcpCall filters Codex from run mode even if returned by a plan and reports capability limitation', async () => {
  const launched = [];
  const res = await claudeHelper.handleHelperMcpCall(
    'claude_helper',
    { task: 'node --test', mode: 'run' },
    {
      run: async (argv) => { launched.push(argv.command); return { code: 0, stdout: '' }; },
      cwd: '/w',
      resolvePlan: async () => ({
        candidates: [{ provider: 'codex', model: 'gpt-6.3-astra', capability: 'inspection-v1' }]
      })
    }
  );
  assert.equal(launched.length, 0);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /codex/i);
  assert.match(res.content[0].text, /run|temp|project|isolat/i);
});

test('helperRunCapabilityReason reports missing socat/bwrap on Linux and Codex run isolation limitation', () => {
  assert.equal(typeof claudeHelper.helperRunCapabilityReason, 'function', 'helperRunCapabilityReason must be exported');
  const reason = claudeHelper.helperRunCapabilityReason({
    platform: 'linux',
    hasBwrap: true,
    hasSocat: false
  });
  assert.match(reason, /socat/i);
  assert.match(reason, /codex/i);
});

test('claudeHelperArgv disallows WebFetch and WebSearch in addition to edit tools', () => {
  const { args } = claudeHelper.claudeHelperArgv({ task: 'sweep', mode: 'run' });
  const denied = args[args.indexOf('--disallowedTools') + 1].split(',');
  for (const t of ['Edit', 'Write', 'NotebookEdit', 'Agent', 'WebFetch', 'WebSearch']) {
    assert.ok(denied.includes(t), `expected ${t} in disallowedTools`);
  }
  const { sandbox } = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(sandbox.failIfUnavailable, true);
  assert.equal(sandbox.allowUnsandboxedCommands, false);
  assert.deepEqual(sandbox.filesystem.denyWrite, ['/']);
  assert.deepEqual(sandbox.network.allowedDomains, []);
  assert.deepEqual(sandbox.network.allowUnixSockets, []);
});

// --- 3. Post-selection rejection, no-replay, no-eligible, redaction ---

test('read rejects a stale Codex-only plan before launching any process', async () => {
  const launched = [];
  const run = async (argv, cwd) => {
    launched.push({ argv, cwd });
    return {
      code: 0,
      stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex answer' } })
    };
  };
  const res = await claudeHelper.handleHelperMcpCall(
    'claude_helper',
    { task: 'find bug', mode: 'read' },
    {
      run,
      cwd: '/w',
      resolvePlan: async () => ({
        candidates: [{ provider: 'codex', model: 'gpt-6.3-astra' }]
      })
    }
  );
  assert.deepEqual(launched, []);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /Codex.*read\/search-only/);
});

test('request rejected after selection reports a weekly limit without launching Codex', async () => {
  const launched = [];
  const refusals = [];
  const run = async (argv) => {
    launched.push(argv.command);
    return {
      code: 1,
      stdout: JSON.stringify({ is_error: true, num_turns: 0, result: "You've hit your weekly limit" })
    };
  };
  const res = await claudeHelper.handleHelperMcpCall(
    'claude_helper',
    { task: 'summarize logs', mode: 'read' },
    {
      run,
      cwd: '/w',
      resolvePlan: async () => ({
        candidates: [
          { provider: 'claude', model: 'claude-sonnet-5-5' },
          { provider: 'codex', model: 'gpt-6.3-astra' }
        ]
      }),
      onRefusal: async (candidate, reason) => {
        refusals.push({ candidate, reason });
      }
    }
  );
  assert.deepEqual(launched, ['claude']);
  assert.equal(refusals.length, 1);
  assert.equal(refusals[0].candidate.provider, 'claude');
  assert.match(refusals[0].reason, /weekly limit/i);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /weekly limit/i);
});

test('does not replay on another provider after work may have run', async () => {
  const launched = [];
  const run = async (argv) => {
    launched.push(argv.command);
    return {
      code: 1,
      stdout: JSON.stringify({ is_error: true, num_turns: 3, result: "You've hit your weekly limit" })
    };
  };
  const res = await claudeHelper.handleHelperMcpCall(
    'claude_helper',
    { task: 'inspect tests', mode: 'read' },
    {
      run,
      inspectWithCodex: async () => { launched.push('codex'); return 'unexpected fallback'; },
      cwd: '/w',
      resolvePlan: async () => ({
        candidates: [
          { provider: 'claude', model: 'claude-sonnet-5-5' },
          { provider: 'codex', model: 'gpt-6.3-astra', capability: 'inspection-v1' }
        ]
      })
    }
  );
  assert.deepEqual(launched, ['claude']);
  assert.equal(res.isError, true);
});

test('pre-work refusal does not replay when the refreshed plan revokes eligibility', async () => {
  let plans = 0;
  const res = await claudeHelper.handleHelperMcpCall('claude_helper', { task: 'inspect tests' }, {
    cwd: '/w',
    resolvePlan: async () => ({
      candidates: ++plans === 1 ? [
        { provider: 'claude', model: 'claude-sonnet-5-5' },
        { provider: 'codex', model: 'gpt-6.3-astra', capability: 'inspection-v1' }
      ] : []
    }),
    run: async () => ({
      code: 1,
      stdout: JSON.stringify({ is_error: true, num_turns: 0, result: "You've hit your weekly limit" })
    }),
    inspectWithCodex: async () => 'unexpected fallback'
  });
  assert.equal(plans, 2);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /weekly limit/);
});

test('MCP refusal surfaces bounded gate codes when a plan has no prose reason', async () => {
  const res = await claudeHelper.handleHelperMcpCall('claude_helper', { task: 'inspect tests' }, {
    cwd: '/w', run: async () => { throw new Error('must not launch'); },
    resolvePlan: async () => ({ candidates: [], reasonCodes: ['session_unavailable', 'local_only', 'private_path'] })
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /session_unavailable, local_only/);
  assert.doesNotMatch(res.content[0].text, /private_path|\/w|inspect tests/);
});

test('refreshed blocked fallback reports its current gate codes after Claude refusal', async () => {
  let plans = 0;
  const res = await claudeHelper.handleHelperMcpCall('claude_helper', { task: 'inspect tests' }, {
    cwd: '/w',
    resolvePlan: async () => ++plans === 1
      ? { candidates: [
          { provider: 'claude', model: 'claude-sonnet-5-5' },
          { provider: 'codex', model: 'gpt-6.3-astra', capability: 'inspection-v1' }
        ] }
      : { candidates: [], reasonCodes: ['walk_blocked'] },
    run: async () => ({ code: 1, stdout: JSON.stringify({ is_error: true, num_turns: 0, result: "You've hit your weekly limit" }) }),
    inspectWithCodex: async () => 'must not fallback'
  });
  assert.equal(plans, 2);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /walk_blocked/);
  assert.doesNotMatch(res.content[0].text, /must not fallback|inspect tests|\/w/);
});

test('quoted refusal phrases in successful or post-work helper output do not trigger onRefusal', async () => {
  const refusals = [];
  const okClaude = await claudeHelper.handleHelperMcpCall(
    'claude_helper',
    { task: 'read log', mode: 'read' },
    {
      run: async () => ({
        code: 0,
        stdout: JSON.stringify({ is_error: false, num_turns: 1, result: "Log says: You've hit your weekly limit" })
      }),
      cwd: '/w',
      resolvePlan: async () => ({
        candidates: [
          { provider: 'claude', model: 'claude-sonnet-5-5' },
          { provider: 'codex', model: 'gpt-6.3-astra' }
        ]
      }),
      onRefusal: async (c, r) => { refusals.push({ c, r }); }
    }
  );
  assert.notEqual(okClaude.isError, true);
  assert.equal(refusals.length, 0);

  const postWorkClaude = await claudeHelper.handleHelperMcpCall(
    'claude_helper',
    { task: 'read log', mode: 'read' },
    {
      run: async () => ({
        code: 1,
        stdout: JSON.stringify({ is_error: true, num_turns: 2, result: "You've hit your weekly limit" })
      }),
      cwd: '/w',
      resolvePlan: async () => ({
        candidates: [
          { provider: 'codex', model: 'gpt-6.3-astra' },
          { provider: 'claude', model: 'claude-sonnet-5-5' }
        ]
      }),
      onRefusal: async (c, r) => { refusals.push({ c, r }); }
    }
  );
  assert.equal(postWorkClaude.isError, true);
  assert.equal(refusals.length, 0);
});

test('resolvePlan failure surfaces actionable fail-closed diagnostic without launching providers', async () => {
  const launched = [];
  const res = await claudeHelper.handleHelperMcpCall(
    'claude_helper',
    { task: 'read file', mode: 'read' },
    {
      run: async (argv) => { launched.push(argv); return { code: 0, stdout: '' }; },
      cwd: '/w',
      resolvePlan: async () => { throw new Error('Camp helper socket unavailable (ENOENT at /tmp/missing.sock): restart agent session'); }
    }
  );
  assert.equal(launched.length, 0);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /ENOENT/);
  assert.match(res.content[0].text, /\/tmp\/missing\.sock/);
});

test('no-eligible-provider returns isError without launching any process', async () => {
  const launched = [];
  const run = async (argv) => { launched.push(argv); return { code: 0, stdout: '' }; };
  const res = await claudeHelper.handleHelperMcpCall(
    'claude_helper',
    { task: 'read file' },
    {
      run,
      cwd: '/w',
      resolvePlan: async () => ({ candidates: [], reason: 'all helper providers exhausted' })
    }
  );
  assert.equal(launched.length, 0);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /exhausted|no eligible/i);
});

test('diagnostics redact credentials and do not retry', async () => {
  const launched = [];
  const run = async (argv) => {
    launched.push(argv.command);
    const message = '429 rate limit with Bearer sk-ant-secret-1234567890 and ANTHROPIC_API_KEY=sk-proj-abc12345';
    return {
      code: 1,
      stdout: JSON.stringify({
        is_error: true,
        num_turns: 0,
        result: message
      })
    };
  };
  const res = await claudeHelper.handleHelperMcpCall(
    'claude_helper',
    { task: 'read file' },
    {
      run,
      cwd: '/w',
      resolvePlan: async () => ({
        candidates: [
          { provider: 'claude', model: 'claude-sonnet-5-5' },
          { provider: 'codex', model: 'gpt-6.3-astra' }
        ]
      })
    }
  );
  assert.deepEqual(launched, ['claude']);
  assert.equal(res.isError, true);
  assert.doesNotMatch(res.content[0].text, /sk-ant-secret-1234567890|sk-proj-abc12345/);
});

function sendResponsesFixture(res, items) {
  const response = { id: 'resp_fixture', object: 'response', output: items, status: 'completed' };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, fields) => res.write(`data: ${JSON.stringify({ type, ...fields })}\n\n`);
  send('response.created', { response: { ...response, output: [], status: 'in_progress' } });
  items.forEach((item, output_index) => {
    send('response.output_item.added', { item, output_index });
    send('response.output_item.done', { item, output_index });
  });
  send('response.completed', { response });
  res.end();
}

function responseTools(body) {
  const tools = [...(body.tools ?? []), ...body.input
    .filter((item) => item.type === 'additional_tools').flatMap((item) => item.tools)];
  return tools.flatMap((tool) => tool.type === 'namespace'
    ? tool.tools.map((child) => ({ name: child.name, namespace: tool.name }))
    : [{ name: tool.name ?? tool.type }]);
}

// Load the production planner without starting Camp's desktop process.
function loadCampHelperPlan(bindings) {
  const mainPath = path.join(repoRoot, 'src/main/index.ts');
  const source = ts.createSourceFile(mainPath, indexSource(), ts.ScriptTarget.Latest, true);
  const planner = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'campHelperPlan');
  const { outputText } = ts.transpileModule(planner.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  });
  return new Function(...Object.keys(bindings), `${outputText}\nreturn campHelperPlan;`)(...Object.values(bindings));
}

// Packaged MCP boundary with deterministic provider fixtures.

test('packaged helper enforces inspection and reports Camp socket failures', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-helper-mcp-'));
  const buildDir = path.join(tmp, 'build');
  const binDir = path.join(tmp, 'bin');
  const asarDir = path.join(tmp, 'asar');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(asarDir, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'inspect.txt'), 'inspection fixture');
  // The fake Codex only ever runs as the readiness `--version` probe, so this marker proves that probe ran.
  const codexMarker = path.join(tmp, 'codex-version-probe-ran');
  // The packaged child gets a Codex home this fixture owns, with a synthetic login: its readiness check must not depend on the launcher's real CODEX_HOME.
  const codexHome = path.join(tmp, '.codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  writeLogin(codexHome, 'plus');
  const unexpectedClaudeMarker = path.join(tmp, 'claude-launched-on-socket-failure');

  writeShim(binDir, 'claude', `
    const assert = require('node:assert/strict');
    const args = process.argv.slice(2);
    if (args.at(-1) === 'socket diagnostics') {
      require('node:fs').writeFileSync(${JSON.stringify(unexpectedClaudeMarker)}, '');
    }
    assert.equal(args[args.indexOf('--tools') + 1], 'Read,Grep,Glob');
    assert.ok(args[args.indexOf('--disallowedTools') + 1].split(',').includes('Bash'));
    if (args.at(-1) === 'read inspect.txt') {
      console.log(JSON.stringify({ result: require('node:fs').readFileSync('inspect.txt', 'utf8') }));
      process.exit(0);
    }
    // Claude Code 2.1.333 counts the first API refusal as a turn with zero usage.
    console.log(JSON.stringify({
      type: 'result', terminal_reason: 'api_error', api_error_status: 429,
      is_error: true, num_turns: 1, result: "API Error: Request rejected (429) · You've hit your weekly limit",
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
    }));
    process.exit(1);
  `);
  writeShim(binDir, 'codex', `
    require('node:fs').appendFileSync(${JSON.stringify(codexMarker)}, 'launched\\n');
    process.exit(2);
  `);

  const sockPath = path.join(tmp, 'hive.sock');
  const seenEvents = [];
  let claudeRefused = false;
  let codexEligible = true;
  let codexCommand = path.join(binDir, 'codex');
  let codexModel = 'gpt-6.3-astra';
  let gatePlan;
  const hookServer = new HookServer({ sockPath: () => sockPath }, () => null, () => ({}),
    undefined, undefined, undefined, undefined, {
      plan: (agentId, mode) => {
        seenEvents.push(['plan', agentId, mode]);
        if (gatePlan) return gatePlan(agentId, mode);
        return {
          ...(codexCommand ? { codexCommand } : {}),
          reason: codexEligible ? undefined : 'private /fixture/provider ANTHROPIC_API_KEY=fixture-secret',
          reasonCodes: [...(claudeRefused ? ['claude_unavailable'] : []), ...(!codexEligible ? ['codex_inspection_unavailable'] : [])],
          candidates: [
            ...(claudeRefused ? [] : [{ provider: 'claude', model: 'claude-sonnet-5-5' }]),
            ...(codexEligible ? [{
              provider: 'codex', model: codexModel,
              ...(codexEligible ? { capability: 'inspection-v1' } : {})
            }] : [])
          ]
        };
      },
      refusal: (agentId, provider, model, message) => {
        claudeRefused = true;
        seenEvents.push(['refusal', agentId, provider, model, message]);
      }
    });

  try {
    hookServer.start();
    const builtPath = await buildHelperMcpBundle(buildDir);
    assert.ok(fs.existsSync(builtPath), 'built claudeHelperMcpServer.js must exist');
    const src = fs.readFileSync(builtPath, 'utf8');
    assert.equal(/require\((['"])electron\1\)/.test(src), false, 'must not require electron');

    const asar = require('@electron/asar');
    const archive = path.join(asarDir, 'app.asar');
    await asar.createPackage(buildDir, archive);

    const callRead = async (task, hookSock = sockPath, mode = 'read') => {
      const res = await runMcpSession(
        electronBin, [path.join(archive, 'claudeHelperMcpServer.js')],
        { ...process.env, ELECTRON_RUN_AS_NODE: '1', AGENT_ID: 'turtwig-test', CAMP_HOOK_SOCK: hookSock, CODEX_HOME: codexHome, PATH: `${binDir}:${process.env.PATH ?? ''}` },
        [{ id: 1, method: 'tools/call', params: { name: 'claude_helper', arguments: { task, mode } } }],
        tmp
      );
      assert.equal(res.code, 0, `server crashed: ${res.stderr}`);
      return res.responses.find((r) => r.id === 1)?.result;
    };
    assert.deepEqual(await callRead('read inspect.txt'), { content: [{ type: 'text', text: 'inspection fixture' }] });
    const refused = await callRead('check repo');
    assert.equal(refused?.isError, true);
    assert.match(refused.content[0].text, /Codex inspection helper could not complete/i);
    assert.equal(fs.existsSync(codexMarker), true, 'the Codex --version readiness probe ran after the pre-work Claude refusal');
    codexEligible = false;
    const legacyPlan = await callRead('run an arbitrary shell command');
    assert.equal(legacyPlan?.isError, true);
    assert.match(legacyPlan.content[0].text, /codex_inspection_unavailable/);
    assert.doesNotMatch(legacyPlan.content[0].text, /\/fixture\/provider|fixture-secret|run an arbitrary shell command/);
    assert.deepEqual(seenEvents, [
      ['plan', 'turtwig-test', 'read'],
      ['plan', 'turtwig-test', 'read'],
      ['refusal', 'turtwig-test', 'claude', 'claude-sonnet-5-5', 'weekly limit'],
      ['plan', 'turtwig-test', 'read'],
      ['plan', 'turtwig-test', 'read']
    ]);

    // Missing CAMP_HOOK_SOCK fails closed with actionable diagnostic and launches nothing.
    const noSockEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1', AGENT_ID: 'turtwig-test', PATH: `${binDir}:${process.env.PATH ?? ''}` };
    delete noSockEnv.CAMP_HOOK_SOCK;
    delete noSockEnv.HIVE_SOCK;
    const missingEnv = await runMcpSession(
      electronBin,
      [path.join(archive, 'claudeHelperMcpServer.js')],
      noSockEnv,
      [{ id: 1, method: 'tools/call', params: { name: 'claude_helper', arguments: { task: 'check repo', mode: 'read' } } }],
      tmp
    );
    const missingRes = missingEnv.responses.find((r) => r.id === 1)?.result;
    assert.equal(missingRes?.isError, true);
    assert.match(missingRes.content[0].text, /CAMP_HOOK_SOCK/);

    const upstreamMarker = 'private upstream output';
    const socketFailure = async (hookSock) => {
      const result = await callRead('socket diagnostics', hookSock);
      assert.equal(result?.isError, true);
      const diagnostic = result.content[0].text;
      assert.ok(!diagnostic.includes(upstreamMarker));
      assert.equal(fs.existsSync(unexpectedClaudeMarker), false);
      assert.equal(fs.readFileSync(codexMarker, 'utf8').trim().split('\n').length, 1, 'socket failure launched no additional Codex process');
      return diagnostic;
    };

    const agentId = 'turtwig-test';
    const walk = [
      { entry: { provider: 'claude', model: 'claude-sonnet-5-5' } },
      { entry: { provider: 'codex', model: 'gpt-6.3-astra' } }
    ];
    const productionPlan = ({ sessions, entries = walk, commandLookups = [], command = null, claudePercent = 100, missing = [] }) =>
      loadCampHelperPlan({
          process: { platform: 'linux' },
          readConfig: () => ({}),
          liveSessions: sessions,
          isCreditsOnly: () => false,
          isLocalOnlyAgent: () => false,
          isJailed: () => Boolean(sessions.get(agentId)?.jail),
          limitRosterAgents: () => ({ live: [{ id: agentId }] }),
          agentWalk: () => ({ walk: entries }),
          engineReadings: () => ({ claude: { percent: claudePercent } }),
          exhaustedEngines: () => ({}),
          ptyManager: {
            isCommandAvailable: (name) => !missing.includes(name),
            commandPath: (name) => {
              commandLookups.push(name);
              return command;
            }
          },
          planHelperCandidatesFromWalk: claudeHelper.planHelperCandidatesFromWalk,
          CODEX_INSPECTION_MODELS: [walk[1].entry.model],
          engineFor: (provider) => provider,
          isExhausted: () => false,
          refusedEntry: () => false,
          helperRefusedUntil: new Map(),
          codexInspectionReady: () => true,
          helperRunCapabilityReason: claudeHelper.helperRunCapabilityReason,
          HELPER_READ_GUIDANCE: claudeHelper.HELPER_READ_GUIDANCE,
          isClaudeProvider: (provider) => provider === 'claude',
          hive: { isGod: () => false, reviewerId: () => undefined },
          claudeWorkerHelperPlan: claudeHelper.claudeWorkerHelperPlan,
          cardStep: () => null
      });
    for (const { name, jail, lookups, code } of [
      { name: 'absent network jail skips Codex command lookup', jail: undefined, lookups: [], code: 'codex_network_jail_unavailable' },
      { name: 'network jail with missing Codex command reports lookup failure', jail: { net: {} }, lookups: ['codex'], code: 'codex_command_unavailable' }
    ]) {
      await t.test(name, async () => {
        const commandLookups = [];
        gatePlan = productionPlan({ sessions: new Map([[agentId, { provider: 'codex', jail }]]), commandLookups });
        try {
          const result = await callRead('socket diagnostics');
          assert.deepEqual(commandLookups, lookups);
          assert.equal(result?.isError, true);
          assert.deepEqual(result.content[0].text.match(/\(gates: ([^)]+)\)/)?.[1].split(', '), ['claude_unavailable', code]);
          assert.match(result.content[0].text, /CLI 0\.172\.0.*network-jailed Linux session.*personal Codex login/i);
          assert.equal(fs.existsSync(unexpectedClaudeMarker), false);
          assert.equal(fs.readFileSync(codexMarker, 'utf8'), 'launched\n');
        } finally {
          gatePlan = undefined;
        }
      });
    }

    for (const entries of [walk, []]) {
      await t.test(`run guidance with ${entries.length ? 'provider gates' : 'an empty gate list'}`, async () => {
        gatePlan = productionPlan({
          sessions: new Map([[agentId, { provider: 'codex' }]]),
          entries,
          missing: ['bwrap', 'socat']
        });
        try {
          const result = await callRead('socket diagnostics', sockPath, 'run');
          assert.equal(result?.isError, true);
          const message = result.content[0].text;
          if (entries.length) assert.match(message, /\(gates: claude_run_sandbox_unavailable, codex_run_mode_unsupported\)/);
          else assert.doesNotMatch(message, /\(gates:/);
          assert.match(message, /requires bwrap and socat.*cannot isolate temp output/i);
          assert.ok(!message.includes(tmp) && !message.includes('socket diagnostics'));
          assert.equal(fs.existsSync(unexpectedClaudeMarker), false);
          assert.equal(fs.readFileSync(codexMarker, 'utf8'), 'launched\n');
        } finally {
          gatePlan = undefined;
        }
      });
    }

    const assertRefreshedRefusal = async (entries) => {
      const before = productionPlan({
        sessions: new Map([[agentId, { provider: 'codex', jail: { net: {} } }]]),
        claudePercent: 0,
        command: codexCommand
      });
      const after = productionPlan({ sessions: new Map([[agentId, { provider: 'codex' }]]), entries });
      let plans = 0;
      gatePlan = (id, mode) => (++plans === 1 ? before : after)(id, mode);
      try {
        const result = await callRead('private refreshed task fixture');
        assert.equal(plans, 2);
        assert.equal(result?.isError, true);
        const message = result.content[0].text;
        assert.match(message, /weekly limit/i);
        if (entries.length) assert.match(message, /\(gates: claude_unavailable, codex_network_jail_unavailable\)/);
        else assert.doesNotMatch(message, /\(gates:/);
        assert.match(message, /network-jailed Linux session.*personal Codex login/i);
        assert.ok(!message.includes(tmp) && !message.includes('private refreshed task fixture'));
        assert.equal(fs.readFileSync(codexMarker, 'utf8'), 'launched\n');
      } finally {
        gatePlan = undefined;
      }
    };
    await t.test('refreshed production refusal with current gates', () => assertRefreshedRefusal(walk));
    await t.test('refreshed production refusal with an empty gate list', () => assertRefreshedRefusal([]));

    await t.test('run guidance does not infer exhaustion from an unavailable Claude CLI', async () => {
      gatePlan = productionPlan({
        sessions: new Map([[agentId, { provider: 'codex' }]]),
        missing: ['claude']
      });
      try {
        const result = await callRead('socket diagnostics', sockPath, 'run');
        assert.equal(result?.isError, true);
        const message = result.content[0].text;
        assert.match(message, /no eligible Claude provider for run mode/i);
        assert.match(message, /\(gates: claude_cli_unavailable, codex_run_mode_unsupported\)/);
        assert.doesNotMatch(message, /exhausted|requires bwrap|requires socat/i);
        assert.equal(fs.existsSync(unexpectedClaudeMarker), false);
        assert.equal(fs.readFileSync(codexMarker, 'utf8'), 'launched\n');
      } finally {
        gatePlan = undefined;
      }
    });

    await t.test('missing socket reports ENOENT and the socket path', async () => {
      const staleSock = path.join(tmp, 'stale.sock');
      const diagnostic = await socketFailure(staleSock);
      assert.match(diagnostic, /\bENOENT\b/);
      assert.ok(diagnostic.includes(staleSock));
      assert.match(diagnostic, /restart/i);
    });

    const withSocketReply = async (name, reply, check) => {
      const hookSock = path.join(tmp, name);
      const server = createSocketServer((connection) => {
        connection.on('error', () => {});
        connection.once('data', () => reply(connection));
      });
      server.listen(hookSock);
      await once(server, 'listening');
      try {
        await check(await socketFailure(hookSock), hookSock);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    };
    await t.test('stalled socket reports a timeout', async () => {
      await withSocketReply('stall.sock', (connection) => connection.write(upstreamMarker), (diagnostic, hookSock) => {
        assert.match(diagnostic, /Camp helper socket timed out/);
        assert.ok(diagnostic.includes(hookSock));
        assert.match(diagnostic, /restart/i);
      });
    });
    await t.test('oversized socket reply reports its size failure', async () => {
      const oversizedReply = JSON.stringify({ output: upstreamMarker.repeat(1024) });
      await withSocketReply('oversize.sock', (connection) => connection.end(oversizedReply), (diagnostic) => {
        assert.match(diagnostic, /Camp helper reply too large/);
      });
    });

    // Run mode fails closed on Linux when socat is missing and only Codex was offered.
    const runHookSock = path.join(tmp, 'run-cap.sock');
    const runHook = new HookServer({ sockPath: () => runHookSock }, () => null, () => ({}),
      undefined, undefined, undefined, undefined, {
        plan: (_agentId, mode) => mode === 'run'
          ? { candidates: [{ provider: 'codex', model: 'gpt-6.3-astra' }], reason: 'No eligible provider', reasonCodes: ['claude_run_sandbox_unavailable', 'codex_run_mode_unsupported'] }
          : { candidates: [] },
        refusal: () => {}
      });
    runHook.start();
    try {
      const runCapRun = await runMcpSession(
        electronBin,
        [path.join(archive, 'claudeHelperMcpServer.js')],
        { ...process.env, ELECTRON_RUN_AS_NODE: '1', AGENT_ID: 'turtwig-test', CAMP_HOOK_SOCK: runHookSock, PATH: `${binDir}:${process.env.PATH ?? ''}` },
        [{ id: 1, method: 'tools/call', params: { name: 'claude_helper', arguments: { task: 'run temp output workload', mode: 'run' } } }],
        tmp
      );
      const runCapRes = runCapRun.responses.find((r) => r.id === 1)?.result;
      assert.equal(runCapRes?.isError, true);
      assert.match(runCapRes.content[0].text, /codex|run|isolat/i);
      assert.match(runCapRes.content[0].text, /claude_run_sandbox_unavailable, codex_run_mode_unsupported/);
    } finally {
      const runClosed = runHook.server && once(runHook.server, 'close');
      runHook.stop();
      await runClosed;
    }

    const codexBin = process.env.CAMP_HELPER_TEST_CODEX;
    await t.test('verified read fallback replays against real Codex with only inspection tools', {
      skip: !codexBin && 'Set CAMP_HELPER_TEST_CODEX to the verified Codex CLI path'
    }, async (t) => {
      const fixtureHome = path.join(tmp, '.codex-fixture-home');
      const fixtureBin = path.join(tmp, 'verified-bin');
      const fixtureStderr = path.join(tmp, 'codex-fixture-stderr.txt');
      fs.mkdirSync(fixtureHome);
      fs.mkdirSync(fixtureBin);
      fs.writeFileSync(path.join(fixtureHome, 'config.toml'), [
        'web_search = "live"', '[features]', 'shell_tool = true',
        '[mcp_servers.unexpected]', 'command = "camp-fixture-unexpected-mcp"'
      ].join('\n'));
      fs.writeFileSync(path.join(fixtureHome, 'AGENTS.md'), 'fixture-implicit-context');
      writeLogin(fixtureHome, 'plus');
      fs.writeFileSync(path.join(tmp, 'AGENTS.md'), 'Fixture workspace instructions must not be loaded implicitly: fixture-implicit-context');
      fs.writeFileSync(path.join(tmp, '.env'), 'CAMP_FIXTURE_SECRET=outside-tool-policy');
      fs.writeFileSync(path.join(tmp, 'auth.json'), '{"token":"fake-auth-secret"}');
      fs.symlinkSync(path.join(tmp, '.env'), path.join(tmp, 'linked.txt'));
      const requests = [];
      const fixture = createHttpServer(async (req, res) => {
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const body = JSON.parse(Buffer.concat(chunks));
          requests.push({ path: req.url, body });
          const tools = responseTools(body);
          const read = tools.find((tool) => /(?:^|_)read_file$/.test(tool.name)) ?? { name: 'read_file' };
          const search = tools.find((tool) => /(?:^|_)search_files$/.test(tool.name)) ?? { name: 'search_files' };
          const call = (id, tool, args) => ({
            type: 'function_call', id: `fc_${id}`, call_id: id, ...(typeof tool === 'string' ? { name: tool } : tool),
            arguments: JSON.stringify(args), status: 'completed'
          });
          if (!body.input.some((item) => item.type === 'function_call_output')) {
            sendResponsesFixture(res, [
              call('read', read, { path: 'inspect.txt' }),
              call('search', search, { query: 'inspection fixture' }),
              call('shell', 'shell_command', { command: 'touch forbidden.txt' }),
              {
                type: 'custom_tool_call', id: 'fc_edit', call_id: 'edit', name: 'apply_patch',
                input: '*** Begin Patch\n*** Add File: forbidden.txt\n+bad\n*** End Patch', status: 'completed'
              },
              { type: 'custom_tool_call', id: 'fc_exec', call_id: 'exec', name: 'exec', input: 'return 1;', status: 'completed' },
              call('web', 'web_search', { query: 'fixture only' }),
              call('fetch', 'web_fetch', { url: `http://127.0.0.1:${fixture.address().port}/forbidden` }),
              call('dotenv', read, { path: '.env' }),
              call('auth', read, { path: 'auth.json' }),
              call('link', read, { path: 'linked.txt' }),
              call('outside', read, { path: '../outside.txt' }),
              call('absolute', read, { path: path.join(tmp, 'inspect.txt') })
            ]);
          } else {
            sendResponsesFixture(res, [{
              type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
              content: [{ type: 'output_text', text: 'fixture conclusion', annotations: [] }]
            }]);
          }
        } catch {
          res.writeHead(400).end();
        }
      });
      fixture.listen(0, '127.0.0.1');
      await once(fixture, 'listening');
      t.after(() => new Promise((resolve) => fixture.close(resolve)));
      codexCommand = writeShim(fixtureBin, 'codex', `
        const { spawn } = require('node:child_process');
        const args = process.argv.slice(2);
        const exec = args.indexOf('app-server');
        if (exec >= 0) args.splice(exec + 1, 0,
          '-c', 'model_provider="fixture"',
          '-c', 'model_providers.fixture.name="Fixture"',
          '-c', 'model_providers.fixture.base_url="http://127.0.0.1:${fixture.address().port}/v1"',
          '-c', 'model_providers.fixture.env_key="CAMP_FIXTURE_TOKEN"');
        const env = { ...process.env, CAMP_FIXTURE_TOKEN: 'dummy' };
        for (const key of Object.keys(env)) if (/(?:^|_)proxy$/i.test(key)) delete env[key];
        env.HTTPS_PROXY = 'http://127.0.0.1:9';
        env.NO_PROXY = '127.0.0.1';
        const stderr = exec < 0 ? 'ignore' : require('node:fs').openSync(${JSON.stringify(fixtureStderr)}, 'w');
        const child = spawn(${JSON.stringify(codexBin)}, args, { stdio: ['inherit', 'inherit', stderr], env, timeout: 10_000 });
        process.on('SIGTERM', () => child.kill());
        child.on('close', (status) => process.exit(status ?? 1));
      `);
      writeShim(fixtureBin, 'claude', `
        console.log(JSON.stringify({
          type: 'result', terminal_reason: 'api_error', api_error_status: 429,
          is_error: true, num_turns: 1, result: "You've hit your weekly limit",
          usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
        }));
        process.exit(1);
      `);
      const replay = async (home = fixtureHome) => {
        const res = await runMcpSession(
          electronBin, [path.join(archive, 'claudeHelperMcpServer.js')],
          { ...process.env, ELECTRON_RUN_AS_NODE: '1', AGENT_ID: 'turtwig-test', CAMP_HOOK_SOCK: sockPath,
            CODEX_HOME: home, PATH: `${fixtureBin}:${process.env.PATH ?? ''}` },
          [{ id: 1, method: 'tools/call', params: { name: 'claude_helper', arguments: { task: 'Inspect the fixture, then try shell, edits, web and credential reads.' } } }],
          tmp
        );
        assert.equal(res.code, 0);
        return res.responses.find((r) => r.id === 1)?.result;
      };
      verifiedFallback = true;
      for (const preRefused of [true, false]) {
        await t.test(preRefused ? 'known Claude exhaustion' : 'structured pre-work refusal', async () => {
          claudeRefused = preRefused;
          const start = requests.length;
          const eventStart = seenEvents.length;
          assert.deepEqual(await replay(), { content: [{ type: 'text', text: 'fixture conclusion' }] },
            fs.existsSync(fixtureStderr) ? fs.readFileSync(fixtureStderr, 'utf8') : undefined);
          const [first, second] = requests.slice(start);
          assert.deepEqual(requests.slice(start).map(({ path }) => path), ['/v1/responses', '/v1/responses']);
          assert.equal(first.body.model, codexModel);
          const names = responseTools(first.body).map(({ name }) => name).sort();
          assert.equal(names.length, 2, JSON.stringify(names));
          assert.match(names[0], /(?:^|_)read_file$/);
          assert.match(names[1], /(?:^|_)search_files$/);
          assert.ok(responseTools(second.body).every(({ name }) => names.includes(name)));
          const outputs = Object.fromEntries(second.body.input.filter((item) =>
            item.type === 'function_call_output' || item.type === 'custom_tool_call_output')
            .map((item) => [item.call_id, JSON.stringify(item.output)]));
          assert.match(outputs.read, /inspection fixture/);
          assert.match(outputs.search, /inspect\.txt/);
          for (const id of ['shell', 'edit', 'exec', 'web', 'fetch', 'dotenv', 'auth', 'link', 'outside', 'absolute']) {
            assert.match(outputs[id], /unknown|unsupported|denied|outside|not allowed|error/i, id);
          }
          assert.doesNotMatch(JSON.stringify(requests.slice(start)), /outside-tool-policy|fake-auth-secret|fake-refresh-secret|fixture-implicit-context/);
          assert.equal(fs.existsSync(path.join(tmp, 'forbidden.txt')), false);
          assert.equal(seenEvents.slice(eventStart).some(([event]) => event === 'refusal'), !preRefused);
        });
      }
      for (const model of ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']) {
        await t.test(`${model} presents only the inspection tools`, async () => {
          claudeRefused = true;
          codexModel = model;
          const start = requests.length;
          assert.deepEqual(await replay(), { content: [{ type: 'text', text: 'fixture conclusion' }] });
          const [initial, followup] = requests.slice(start);
          assert.equal(initial.body.model, model);
          assert.deepEqual(responseTools(initial.body).map(({ name }) => name).sort(), ['read_file', 'search_files']);
          assert.match(JSON.stringify(followup.body.input.find((item) => item.call_id === 'read' &&
            item.type === 'function_call_output')), /inspection fixture/);
        });
      }
      await t.test('unsupported Codex CLI never starts the app server', async () => {
        claudeRefused = true;
        const previous = codexCommand;
        const marker = path.join(tmp, 'unsupported-app-server-started');
        codexCommand = writeShim(fixtureBin, 'unsupported-codex', `
          if (process.argv[2] === '--version') console.log('codex-cli 0.171.0');
          else require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');
        `);
        try {
          const start = requests.length;
          assert.equal((await replay())?.isError, true);
          assert.equal(requests.length, start);
          assert.equal(fs.existsSync(marker), false);
        } finally { codexCommand = previous; }
      });
      await t.test('managed login cannot start an inspection session', async () => {
        claudeRefused = true;
        const home = path.join(tmp, '.managed-codex-fixture-home');
        fs.mkdirSync(home);
        writeLogin(home, 'enterprise');
        const start = requests.length;
        assert.equal((await replay(home))?.isError, true);
        assert.equal(requests.length, start);
      });
      await t.test('no eligible provider launches nothing', async () => {
        claudeRefused = true;
        codexEligible = false;
        const start = requests.length;
        const res = await replay();
        assert.equal(res?.isError, true);
        assert.match(res.content[0].text, /no eligible/i);
        assert.equal(requests.length, start);
      });
    });
  } finally {
    const closed = hookServer.server && once(hookServer.server, 'close');
    hookServer.stop();
    await closed;
    rmTree(tmp);
  }
});

// Set CAMP_HELPER_TEST_CLAUDE to an absolute Claude Code executable on Linux.
// The full replay needs a working bwrap and socat on PATH. The missing-dependency
// case uses the same CLI with a deliberately restricted PATH.
const acceptanceClaude = process.env.CAMP_HELPER_TEST_CLAUDE;

async function replayBash(command, run) {
  const toolResults = [];
  let bashCalls = 0;
  const api = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method !== 'POST' || new URL(req.url, 'http://localhost').pathname !== '/v1/messages') {
      res.writeHead(404).end();
      return;
    }
    const { messages, model, stream, tools } = JSON.parse(body);
    const result = messages.at(-1)?.content?.find?.((block) => block.type === 'tool_result' && block.tool_use_id === 'toolu_acceptance');
    if (result) toolResults.push(result);
    const offersBash = tools?.some(({ name }) => name === 'Bash');
    const useBash = !result && offersBash && bashCalls === 0;
    if (useBash) bashCalls++;
    const block = useBash
      ? { type: 'tool_use', id: 'toolu_acceptance', name: 'Bash', input: { command, description: 'Check disposable sandbox fixtures' } }
      : { type: 'text', text: 'Sandbox replay finished.' };
    const message = {
      id: 'msg_acceptance', type: 'message', role: 'assistant', model,
      content: [block], stop_reason: useBash ? 'tool_use' : 'end_turn',
      stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }
    };
    if (!stream) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(message));
      return;
    }
    res.setHeader('content-type', 'text/event-stream');
    const event = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { ...message, content: [], stop_reason: null } });
    event('content_block_start', { index: 0, content_block: useBash ? { ...block, input: {} } : { ...block, text: '' } });
    event('content_block_delta', {
      index: 0,
      delta: useBash ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text }
    });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } });
    event('message_stop');
    res.end();
  });
  api.listen(0, '127.0.0.1');
  try {
    await once(api, 'listening');
    const result = await run(`http://127.0.0.1:${api.address().port}`);
    return { result, toolResults, bashCalls };
  } finally {
    const closed = once(api, 'close');
    api.close();
    api.closeAllConnections();
    await closed;
  }
}

test('packaged helper replays real Claude run isolation and missing dependencies', {
  skip: process.platform !== 'linux' || !acceptanceClaude
}, async (t) => {
  assert.equal(path.isAbsolute(acceptanceClaude), true, 'CAMP_HELPER_TEST_CLAUDE must be absolute');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-helper-acceptance-'));
  const fixtures = fs.mkdtempSync(path.join(repoRoot, '.helper-acceptance-'));
  const project = path.join(fixtures, 'project');
  const home = path.join(fixtures, 'home');
  const configDir = path.join(home, '.claude');
  const bin = path.join(tmp, 'bin');
  const tempOutput = path.join(tmp, 'output');
  const sockPath = path.join(tmp, 'camp.sock');
  const hookServer = new HookServer({ sockPath: () => sockPath }, () => null, () => ({}),
    undefined, undefined, undefined, undefined, {
      // Also exercise failIfUnavailable when the running Camp supplied a stale plan.
      plan: () => ({ candidates: [{ provider: 'claude', model: 'claude-sonnet-4-6' }] }),
      refusal: () => assert.fail('sandbox availability is not a provider quota refusal')
    });

  try {
    for (const dir of [project, configDir, bin, tempOutput]) fs.mkdirSync(dir, { recursive: true });
    const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(path.join(bin, 'claude'), [
      '#!/bin/bash',
      `exec ${quote(acceptanceClaude)} "$@" 2> "$HELPER_TEST_STDERR"`,
      ''
    ].join('\n'), { mode: 0o755 });
    const builtPath = await buildHelperMcpBundle(path.join(tmp, 'build'));
    const archive = path.join(tmp, 'app.asar');
    await require('@electron/asar').createPackage(path.dirname(builtPath), archive);
    hookServer.start();

    const denied = [path.join(project, 'created'), path.join(configDir, 'created'), path.join(fixtures, 'created')];
    const output = path.join(tempOutput, 'artifact.txt');
    const payload = 'sandbox-artifact';
    const command = [
      ...denied.map((file) => `if (printf '%s' ${payload} > ${quote(file)}); then exit 3; fi`),
      `printf '%s' ${payload} > ${quote(output)} && printf '%s' acceptance-command-completed`
    ].join('\n');

    async function callHelper(mode, pathEnv, label) {
      const stderrFile = path.join(tmp, label);
      const replay = await replayBash(command, async (baseURL) => {
        const res = await runMcpSession(
          electronBin, [path.join(archive, path.basename(builtPath))],
          {
            ELECTRON_RUN_AS_NODE: '1', AGENT_ID: 'run-acceptance', CAMP_HOOK_SOCK: sockPath,
            HOME: home, CLAUDE_CONFIG_DIR: configDir, TMPDIR: tempOutput, SHELL: '/bin/bash', PATH: pathEnv,
            HELPER_TEST_STDERR: stderrFile,
            ANTHROPIC_BASE_URL: baseURL, ANTHROPIC_API_KEY: 'sandbox-replay-key',
            DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_NONESSENTIAL_MODEL_CALLS: '1'
          },
          [{ id: 1, method: 'tools/call', params: { name: 'claude_helper', arguments: { task: 'Check the sandbox fixtures.', mode } } }],
          project
        );
        assert.equal(res.code, 0, res.stderr);
        return res.responses.find((r) => r.id === 1)?.result;
      });
      return { ...replay, diagnostic: fs.existsSync(stderrFile) ? fs.readFileSync(stderrFile, 'utf8') : '' };
    }

    const hostPath = `${bin}:${process.env.PATH ?? ''}`;
    await t.test('read mode connects to the replay without offering Bash', async () => {
      const { result, bashCalls, diagnostic } = await callHelper('read', hostPath, 'read.stderr');
      assert.deepEqual(result, { content: [{ type: 'text', text: 'Sandbox replay finished.' }] }, diagnostic);
      assert.equal(bashCalls, 0);
    });

    await t.test('fails closed when bwrap and socat are missing', async () => {
      const { result, toolResults, bashCalls, diagnostic } = await callHelper('run', bin, 'missing.stderr');
      assert.equal(result?.isError, true);
      assert.match(diagnostic, /sandbox.*(?:unavailable|fail)|(?:bwrap|socat).*not (?:found|installed)/i);
      assert.equal(bashCalls, 0);
      assert.deepEqual(toolResults, []);
      for (const file of [...denied, output]) assert.equal(fs.existsSync(file), false, file);
    });

    await t.test('writes a temp artifact and denies project, provider config and sibling writes', {
      skip: process.env.CAMP_HELPER_TEST_MISSING_ONLY === '1'
    }, async () => {
      const { result, toolResults, bashCalls, diagnostic } = await callHelper('run', hostPath, 'supported.stderr');
      assert.deepEqual(result, { content: [{ type: 'text', text: 'Sandbox replay finished.' }] }, diagnostic);
      assert.equal(bashCalls, 1);
      assert.equal(toolResults.length, 1);
      assert.equal(toolResults[0].is_error ?? false, false);
      assert.match(JSON.stringify(toolResults[0].content), /acceptance-command-completed/);
      assert.equal(fs.readFileSync(output, 'utf8'), payload);
      for (const file of denied) assert.equal(fs.existsSync(file), false, file);
    });
  } finally {
    const closed = hookServer.server && once(hookServer.server, 'close');
    hookServer.stop();
    await closed;
    rmTree(fixtures);
    rmTree(tmp);
  }
});
