'use strict';

/**
 * Card 2394: the Boss compaction threshold (contextTrigger.compact.bossMinContextTokens, ~120k,
 * approved 2026-10-20 in c5646a85) never fired as a threshold. It only gated Camp's hourly
 * /compact tick, and the Boss was exempt from every Claude auto-compact window, so its context
 * ran to 127k-340k between ticks. Every compaction in Boss transcripts fdebb66a, 9762dbb3,
 * 840473e1 and 87e32caf is trigger "manual" at roughly :06 past the hour; none is "auto".
 *
 * The fix puts the threshold into the Boss launch itself, on every path:
 *  - Claude CLI (PTY): CLAUDE_CODE_AUTO_COMPACT_WINDOW = budget + Claude Code's 33k autocompact
 *    buffer, so the CLI auto-compacts at the budget (`claude -p /context` on 2.1.339 with 153000
 *    shows a 153k window and a 33k "Autocompact buffer"; workers on 250000 compact at ~217k).
 *  - Agent SDK fallback: the same window reaches the runner's SDK env (the runner drops every
 *    CLAUDE_* key from payload.env, so it needs its own typed field).
 *  - Codex Boss: `-c model_auto_compact_token_limit=<budget>`, Codex's own auto-compact limit.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const REPO = path.join(__dirname, '..');
const RUNNER = path.join(REPO, 'resources', 'agent-sdk-worker-runner.mjs');
const KEY = 'sk-ant-promo-secret-2394';

const {
  bossCompactLaunch,
  bossAutoCompactWindow,
  CLAUDE_AUTOCOMPACT_BUFFER_TOKENS,
  CLAUDE_MIN_AUTO_COMPACT_WINDOW,
  contextLaunch,
  workerContextEnv,
  WORKER_SUBAGENT_MODEL,
} = loadTs('src/main/workerLaunch.ts');
const { sdkWakeRequestFor } = loadTs('src/main/bossWakeRequest.ts');
const { buildAgentSdkPayload } = loadTs('src/main/agentSdkWorker.ts');
const { contextRuleOf, DEFAULT_CONTEXT_TRIGGER } = loadTs('src/shared/triggers.ts');

// The budget is whatever config holds (Lime moved it 120k -> 250k on 12-11), so every check runs
// on several budgets read back through contextRuleOf, the reader index.ts's contextRule uses.
const BUDGETS = [120_000, 250_000, 400_000];
const configWith = (budget, over = {}) => ({ contextTrigger: { ...DEFAULT_CONTEXT_TRIGGER, compact: { ...DEFAULT_CONTEXT_TRIGGER.compact, bossMinContextTokens: budget, ...over } } });
const BUDGET = BUDGETS[1];
const rule = (over = {}) => contextRuleOf(configWith(BUDGET, over), 'compact');
const windowFor = (budget) => budget + CLAUDE_AUTOCOMPACT_BUFFER_TOKENS;

// ---- the window arithmetic -------------------------------------------------------------------------

test('the Claude window is the Boss budget plus the measured 33k autocompact buffer, floored at the CLI minimum', () => {
  assert.equal(CLAUDE_AUTOCOMPACT_BUFFER_TOKENS, 33_000);
  assert.equal(CLAUDE_MIN_AUTO_COMPACT_WINDOW, 100_000);
  for (const budget of BUDGETS) {
    const window = bossAutoCompactWindow(contextRuleOf(configWith(budget), 'compact'));
    assert.equal(window - CLAUDE_AUTOCOMPACT_BUFFER_TOKENS, budget, 'the CLI compacts at the configured budget');
  }
  // Below the CLI floor Claude Code ignores the value; send the floor rather than an ignored size.
  assert.equal(bossAutoCompactWindow(rule({ bossMinContextTokens: 40_000 })), CLAUDE_MIN_AUTO_COMPACT_WINDOW);
});

test('no Boss window when the compact rule is off or carries no absolute budget', () => {
  assert.equal(bossAutoCompactWindow(rule({ enabled: false })), undefined);
  assert.equal(bossAutoCompactWindow(rule({ bossMinContextTokens: 0 })), undefined);
  assert.equal(bossAutoCompactWindow(rule({ bossMinContextTokens: undefined })), undefined);
  assert.equal(bossAutoCompactWindow(undefined), undefined);
});

// ---- path 1: Claude CLI (PTY) Boss ----------------------------------------------------------------

test('Claude CLI Boss launch carries CLAUDE_CODE_AUTO_COMPACT_WINDOW for the budget and no extra argv', () => {
  assert.deepEqual(bossCompactLaunch('claude', rule()), { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(windowFor(BUDGET)) }, args: [] });
});

// ---- path 3: Codex Boss ------------------------------------------------------------------------------

test('Codex Boss launch carries model_auto_compact_token_limit at the budget and no Claude env', () => {
  assert.deepEqual(bossCompactLaunch('codex', rule()), { env: {}, args: ['-c', `model_auto_compact_token_limit=${BUDGET}`] });
});

test('a rule that is off or has no budget adds nothing to any Boss launch', () => {
  for (const provider of ['claude', 'codex']) {
    assert.deepEqual(bossCompactLaunch(provider, rule({ enabled: false })), { env: {}, args: [] });
    assert.deepEqual(bossCompactLaunch(provider, rule({ bossMinContextTokens: 0 })), { env: {}, args: [] });
  }
});

test('providers with no auto-compact limit Camp can set get nothing', () => {
  for (const provider of ['agy', 'opencode', 'crush', 'copilot', 'kimi', 'pi', 'qwen']) {
    assert.deepEqual(bossCompactLaunch(provider, rule()), { env: {}, args: [] });
  }
});

test('the worker cap is unchanged: workers keep 250000, the Boss is not given the worker cap', () => {
  assert.deepEqual(workerContextEnv('claude', false, 'w1'), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000', CLAUDE_CODE_SUBAGENT_MODEL: WORKER_SUBAGENT_MODEL });
  assert.deepEqual(workerContextEnv('claude', true, 'god'), {});
});

// spawnAgentProcess merges contextLaunch(opts, provider, contextRule('compact')) onto opts, so these
// call it the way that line does, on spawn options shaped like the PTY Boss and worker launches.
const spawnOpts = (over = {}) => ({ id: 'w1', env: { HIVE_AGENT_ID: 'x' }, args: ['--model', 'm', 'prompt'], ...over });

test('a Claude Boss spawn gets the Boss window from the configured budget, keeps its injected env, and no worker cap', () => {
  for (const budget of BUDGETS) {
    const opts = spawnOpts({ id: 'god', hive: { isGod: true, id: 'god' } });
    const out = contextLaunch(opts, 'claude', contextRuleOf(configWith(budget), 'compact'));
    assert.deepEqual(out.env, { HIVE_AGENT_ID: 'x', CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(windowFor(budget)) });
    assert.deepEqual(out.args, ['--model', 'm', 'prompt']);
  }
});

test('a Codex Boss spawn prepends the budget limit before any prompt (Codex reads -c as a root option)', () => {
  const opts = spawnOpts({ hive: { isGod: true, id: 'god' } });
  const out = contextLaunch(opts, 'codex', rule());
  assert.deepEqual(out.args, ['-c', `model_auto_compact_token_limit=${BUDGET}`, '--model', 'm', 'prompt']);
  assert.deepEqual(out.env, { HIVE_AGENT_ID: 'x' });
});

test('a worker spawn gets the worker cap and never the Boss budget', () => {
  const out = contextLaunch(spawnOpts({ hive: { isGod: false, id: 'w1' } }), 'claude', rule());
  assert.deepEqual(out.env, { HIVE_AGENT_ID: 'x', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000', CLAUDE_CODE_SUBAGENT_MODEL: WORKER_SUBAGENT_MODEL });
  assert.deepEqual(contextLaunch(spawnOpts({ hive: { isGod: false, id: 'w1' } }), 'codex', rule()).args, ['--model', 'm', 'prompt']);
});

test('a Boss spawn with the rule off or no budget adds nothing, and a spawn with no env or args still works', () => {
  for (const off of [rule({ enabled: false }), rule({ bossMinContextTokens: undefined })]) {
    assert.deepEqual(contextLaunch(spawnOpts({ hive: { isGod: true, id: 'god' } }), 'claude', off), { env: { HIVE_AGENT_ID: 'x' }, args: ['--model', 'm', 'prompt'] });
  }
  assert.deepEqual(contextLaunch({ hive: { isGod: true, id: 'god' } }, 'codex', rule()), { env: {}, args: ['-c', `model_auto_compact_token_limit=${BUDGET}`] });
});

test('with no compact rule configured, the Boss spawn follows the default rule', () => {
  const out = contextLaunch(spawnOpts({ hive: { isGod: true, id: 'god' } }), 'claude', contextRuleOf({}, 'compact'));
  const expected = bossAutoCompactWindow(DEFAULT_CONTEXT_TRIGGER.compact);
  assert.equal(out.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, expected === undefined ? undefined : String(expected));
});

test('index.ts routes both launch paths through the helpers tested here', () => {
  // The behaviour is tested above by calling the helpers; this only pins that the two call sites use them.
  const src = indexSource();
  assert.match(src, /Object\.assign\(opts, contextLaunch\(opts, provider, contextRule\('compact'\), compactAtFor\(agentId, agentAutoCompactAt\?\.\[agentId\], contextLimits\), contextLimits\?\.workers\)\)/);
  assert.match(src, /compactRule: \(\) => contextRule\('compact'\),/);
  assert.match(src, /return contextRuleOf\(readConfig\(\), action\)/);
});

// ---- path 2: Agent SDK fallback Boss --------------------------------------------------------------

test('a Boss SDK wake request carries the window for the configured budget; a worker wake does not', () => {
  for (const budget of BUDGETS) {
    const deps = { systemPrompt: () => 'Boss', mcpServers: () => ({}), compactRule: () => contextRuleOf(configWith(budget), 'compact') };
    assert.equal(sdkWakeRequestFor({ agentId: 'god', boss: true }, deps).autoCompactWindow, windowFor(budget));
    assert.equal(sdkWakeRequestFor({ agentId: 'w1' }, deps).autoCompactWindow, undefined);
  }
  const base = { systemPrompt: () => 'Boss', mcpServers: () => ({}) };
  for (const off of [{ ...base, compactRule: () => rule({ enabled: false }) }, { ...base, compactRule: () => undefined }, base]) {
    assert.equal('autoCompactWindow' in sdkWakeRequestFor({ agentId: 'god', boss: true }, off), false);
  }
});

test('the runner payload carries autoCompactWindow from the wake request', () => {
  const req = { agentId: 'god', wake: 'doing', cwd: '/c', prompt: 'p', autoCompactWindow: 153_000 };
  assert.equal(buildAgentSdkPayload(req, { homeDir: '/h' }).autoCompactWindow, 153_000);
  const { autoCompactWindow, ...plain } = req;
  void autoCompactWindow;
  assert.equal('autoCompactWindow' in buildAgentSdkPayload(plain, { homeDir: '/h' }), false);
});

function tmp(t) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-2394-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function fakeSdk(base) {
  const sdkDir = path.join(base, 'sdk');
  const pkg = path.join(sdkDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(sdkDir, 'package.json'), '{"name":"h"}');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: '0.0.1', type: 'module', exports: './index.mjs' }));
  const cap = path.join(base, 'cap.json');
  fs.writeFileSync(path.join(pkg, 'index.mjs'), `
import { writeFileSync } from 'node:fs';
export async function* query({ prompt, options }) {
  writeFileSync(${JSON.stringify(cap)}, JSON.stringify({ options }));
  yield { type: 'result', subtype: 'success', is_error: false, session_id: 's', result: 'ok', num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } };
}
`);
  return { sdkDir, cap };
}

const RUNNER_TIMEOUT_MS = 30_000;

function runRunner(base, payload) {
  const file = path.join(base, 'payload.json');
  fs.writeFileSync(file, JSON.stringify({ agentId: 'god', wake: 'doing', cwd: base, homeDir: path.join(base, 'home'), prompt: 'p', ...payload }));
  const { sdkDir, cap } = fakeSdk(base);
  const r = spawnSync(process.execPath, [RUNNER, file, sdkDir], {
    encoding: 'utf8',
    timeout: RUNNER_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    env: {
      PATH: process.env.PATH,
      ...(process.env.ELECTRON_RUN_AS_NODE === undefined ? {} : { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE }),
      CAMP_CONSOLE_KEY: KEY
    }
  });
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`runner did not finish within ${RUNNER_TIMEOUT_MS} ms`);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(fs.readFileSync(cap, 'utf8')).options;
}

test('the SDK runner hands autoCompactWindow to the Claude process env', (t) => {
  const base = tmp(t);
  assert.equal(runRunner(base, { autoCompactWindow: 153_000 }).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '153000');
});

test('the SDK runner also passes the window in its inline settings env, which outranks a settings file (card 708)', (t) => {
  assert.deepEqual(runRunner(tmp(t), { autoCompactWindow: 153_000 }).settings.env, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '153000' });
  assert.equal(runRunner(tmp(t), {}).settings.env, undefined);
});

test('the SDK runner sets no window without the field, and payload.env still cannot set CLAUDE_* keys', (t) => {
  const base = tmp(t);
  const options = runRunner(base, { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '999999' } });
  assert.equal(options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
});

test('the SDK runner ignores a window that is not a usable size', (t) => {
  for (const bad of [50_000, 'x', -1, 1.5]) {
    const base = tmp(t);
    assert.equal(runRunner(base, { autoCompactWindow: bad }).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined, String(bad));
  }
});
