// Persistent-worker Agent SDK wake runner billed strictly to CAMP_CONSOLE_KEY (never OAuth/subscription).
// Usage: node agent-sdk-worker-runner.mjs <payloadJsonPath> <sdkDir>
// One invocation = one wake. Streams WORKER_EVENT <json> lines (text/tool/session), then one
// WORKER_RESULT block and one CREDITS_USAGE line. Resumes the worker's tracked session when
// payload.sessionId is set. Never prints the key.
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_MODEL = 'claude-sonnet-5-5';
const DEFAULT_MAX_BUDGET_USD = 1.0;
const DEFAULT_MAX_TURNS = 40;
const TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'];
const DISALLOWED = ['WebFetch', 'WebSearch', 'Task', 'NotebookEdit'];

const key = process.env.CAMP_CONSOLE_KEY?.trim();
const [payloadPath, sdkDir] = process.argv.slice(2);
const redact = (text) => (key ? String(text).split(key).join('[key]') : String(text));
const str = (v) => (typeof v === 'string' ? v.trim() : '');

if (!key) {
  console.error('refused: CAMP_CONSOLE_KEY is required (never falls back to OAuth or subscription)');
  process.exit(2);
}
if (!payloadPath || !sdkDir) {
  console.error('usage: node agent-sdk-worker-runner.mjs <payloadJsonPath> <sdkDir>');
  process.exit(2);
}
let payload;
try {
  payload = JSON.parse(readFileSync(payloadPath, 'utf8'));
} catch (e) {
  console.error(`refused: invalid payload json: ${redact(e?.message ?? e)}`);
  process.exit(2);
}

const agentId = str(payload?.agentId);
const cwd = str(payload?.cwd);
const homeDir = str(payload?.homeDir);
const prompt = typeof payload?.prompt === 'string' ? payload.prompt : '';
const wake = str(payload?.wake) || 'todo';
const sessionId = str(payload?.sessionId);
const model = str(payload?.model) || DEFAULT_MODEL;
const maxBudgetUsd = Number.isFinite(payload?.maxBudgetUsd) && payload.maxBudgetUsd > 0 ? payload.maxBudgetUsd : DEFAULT_MAX_BUDGET_USD;
const maxTurns = Number.isInteger(payload?.maxTurns) && payload.maxTurns > 0 ? payload.maxTurns : DEFAULT_MAX_TURNS;

if (!agentId || !prompt.trim()) {
  console.error('refused: payload requires agentId and prompt');
  process.exit(2);
}
if (!cwd || !isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
  console.error(`refused: invalid cwd "${cwd}" (must be an existing absolute directory)`);
  process.exit(2);
}
if (!homeDir || !isAbsolute(homeDir)) {
  console.error('refused: homeDir must be an absolute per-agent directory (holds the resumable session, never a login)');
  process.exit(2);
}
// Per-agent HOME and CLAUDE_CONFIG_DIR: persists the session for resume, holds no OAuth/subscription credential.
const claudeConfigDir = join(homeDir, '.claude');
mkdirSync(claudeConfigDir, { recursive: true });

const env = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: homeDir,
  CLAUDE_CONFIG_DIR: claudeConfigDir,
  ANTHROPIC_API_KEY: key,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1'
};
for (const k of ['AGENT_ID', 'HIVE_SOCK', 'HIVE_ROOT', 'LANG', 'TMPDIR']) if (process.env[k]) env[k] = process.env[k];
// Inside the worker jail (card 3122) the CLI reaches the network only through the jail's proxy, and git keeps the jail's no-auto-track config.
const JAIL_ENV = ['HIVE_JAIL', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
for (const k of Object.keys(process.env)) if (JAIL_ENV.includes(k) || /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) env[k] = process.env[k];
if (payload.env && typeof payload.env === 'object') {
  for (const [k, v] of Object.entries(payload.env)) {
    if (typeof v === 'string' && !/^(ANTHROPIC_|CLAUDE_|CAMP_CONSOLE_KEY$)/.test(k)) env[k] = v;
  }
}
// Whose session this is comes from Camp: the sweep after a crash finds the claude child by these two.
for (const k of ['AGENT_ID', 'HIVE_ROOT']) if (process.env[k]) env[k] = process.env[k];
// The Boss budget as Claude Code's auto-compact window; a size the CLI would ignore is not sent.
// It also rides in the inline settings env, which outranks any settings file's env (card 708).
const settingsEnv = {};
const MIN_AUTO_COMPACT_WINDOW = 100_000;
if (Number.isInteger(payload.autoCompactWindow) && payload.autoCompactWindow >= MIN_AUTO_COMPACT_WINDOW) {
  settingsEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW = env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(payload.autoCompactWindow);
}

const emit = (ev) => console.log('WORKER_EVENT ' + redact(JSON.stringify(ev)));
// The line a tool call is about (its description, else its command or path), for the floor's live step.
const TOOL_DETAIL_KEYS = ['description', 'command', 'file_path', 'path', 'pattern', 'url', 'query'];
const TOOL_DETAIL_MAX = 200;
const TOOL_RESULT_MAX = 1500;
const TOOL_INPUT_MAX = 300;
// Redact the whole text, then clip: a key cut at the clip boundary would otherwise leave a fragment redact cannot match.
const redactClip = (text, max) => redact(text).slice(0, max);
const toolDetail = (input) => {
  for (const k of TOOL_DETAIL_KEYS) {
    const v = input?.[k];
    if (typeof v === 'string' && v.trim()) return redactClip(v.trim(), TOOL_DETAIL_MAX);
  }
  return '';
};
const systemPrompt = typeof payload.systemPrompt === 'string' && payload.systemPrompt.trim()
  ? payload.systemPrompt
  : `You are persistent Camp worker "${agentId}" on a ${wake} wake, running on promotional API credits. ` +
    'Work only inside the given working directory. Never run git push and never print API keys or secrets.';
const usageBase = { route: 'agent-sdk-worker', agentId, wake, model };
// A Boss wake carries its MCP servers (the camp tools); a worker's payload has none, so its tool set is TOOLS alone.
const mcpServers = payload.mcpServers && typeof payload.mcpServers === 'object' && !Array.isArray(payload.mcpServers) && Object.keys(payload.mcpServers).length
  ? payload.mcpServers
  : undefined;
const allowedTools = mcpServers
  ? [...TOOLS, ...Object.keys(mcpServers).map((name) => `mcp__${name}__*`)]
  : TOOLS;

try {
  const req = createRequire(join(sdkDir, 'package.json'));
  const { query } = await import(pathToFileURL(req.resolve('@anthropic-ai/claude-agent-sdk')).href);
  let sawResult = false;
  let seenSession = '';
  let lastCtx;
  for await (const m of query({
    prompt,
    options: {
      model,
      cwd,
      env,
      systemPrompt,
      tools: TOOLS,
      allowedTools,
      disallowedTools: DISALLOWED,
      ...(mcpServers ? { mcpServers } : {}),
      permissionMode: 'dontAsk',
      settingSources: [],
      // No Claude/Anthropic co-author trailer on the worker's commits (Lime's rule for every repo).
      settings: { attribution: { commit: '', pr: '' }, ...(Object.keys(settingsEnv).length ? { env: settingsEnv } : {}) },
      maxTurns,
      ...(typeof payload?.effort === 'string' ? { effort: payload.effort } : {}),
      maxBudgetUsd,
      persistSession: true,
      ...(sessionId ? { resume: sessionId } : {})
    }
  })) {
    if (m.session_id && m.session_id !== seenSession) {
      seenSession = m.session_id;
      emit({ t: 'session', sessionId: seenSession });
    }
    if (m.type === 'assistant') {
      // A subagent's messages (parent_tool_use_id set) are not turns of this wake, so the live count stops at num_turns.
      // The prompt's size this turn (fresh + cached input) is the context the session holds.
      const u = m.message?.usage;
      const ctx = !m.parent_tool_use_id && u ? (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) : undefined;
      if (ctx !== undefined) lastCtx = ctx;
      // Priced live by the scheduler; keyed by message id so a message split across stream pieces counts once.
      if (u && m.message?.id) emit({ t: 'usage', messageId: m.message.id, model: m.message.model ?? model, input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheCreation: u.cache_creation_input_tokens ?? 0 });
      if (!m.parent_tool_use_id) emit({ t: 'turn', ...(ctx !== undefined ? { ctx } : {}) });
      for (const b of m.message?.content ?? []) {
        if (b?.type === 'text' && b.text) emit({ t: 'text', text: b.text });
        else if (b?.type === 'tool_use') emit({ t: 'tool', name: b.name, input: redactClip(JSON.stringify(b.input ?? {}), TOOL_INPUT_MAX), detail: toolDetail(b.input) });
      }
      continue;
    }
    if (m.type === 'user') {
      // Tool results come back as user messages (a subagent's too, like its calls); the transcript view shows them clipped.
      if (!Array.isArray(m.message?.content)) continue;
      for (const b of m.message.content) {
        if (b?.type !== 'tool_result') continue;
        const parts = Array.isArray(b.content) ? b.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n') : String(b.content ?? '');
        emit({ t: 'result', text: redactClip(parts, TOOL_RESULT_MAX), isError: b.is_error === true });
      }
      continue;
    }
    if (m.type !== 'result') continue;
    sawResult = true;
    const windows = Object.values(m.modelUsage ?? {}).map((x) => x?.contextWindow).filter((w) => Number.isFinite(w) && w > 0);
    if (lastCtx !== undefined && windows.length) emit({ t: 'context', tokens: lastCtx, limit: Math.max(...windows) });
    console.log(`WORKER_RESULT_BEGIN\n${redact(m.result ?? '')}\nWORKER_RESULT_END`);
    console.log('CREDITS_USAGE ' + JSON.stringify({
      ...usageBase,
      session_id: m.session_id ?? seenSession,
      resumed: Boolean(sessionId),
      subtype: m.subtype,
      is_error: m.is_error,
      num_turns: m.num_turns,
      ...(m.usage ?? {}),
      models_used: Object.keys(m.modelUsage ?? {}),
      cost_usd: m.total_cost_usd
    }));
    if (m.is_error) process.exitCode = 1;
  }
  if (!sawResult) {
    console.log('CREDITS_USAGE ' + JSON.stringify({ ...usageBase, error: 'Agent SDK stream ended without a result message' }));
    process.exitCode = 1;
  }
} catch (e) {
  console.log('CREDITS_USAGE ' + JSON.stringify({ ...usageBase, error: redact(e?.message ?? String(e)).slice(0, 300) }));
  process.exitCode = 1;
}
