// Reusable Agent SDK card runner billed strictly to CAMP_CONSOLE_KEY (never the subscription).
// Usage: node credits-card-runner.mjs <payloadJsonPath> <sdkDir>
// Prints CARD_RESULT_BEGIN/CARD_RESULT_END and one CREDITS_USAGE line; never prints the key.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_MODEL = 'claude-sonnet-5-5';
const DEFAULT_MAX_BUDGET_USD = 1.0;
const DEFAULT_MAX_TURNS = 40;
const VALID_MODES = new Set(['readonly', 'edit']);
const READONLY_TOOLS = ['Read', 'Grep', 'Glob'];
const READONLY_DISALLOWED = ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task'];
const EDIT_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'];
const EDIT_DISALLOWED = ['WebFetch', 'WebSearch', 'Task'];

const key = process.env.CAMP_CONSOLE_KEY?.trim();
const [payloadPath, sdkDir] = process.argv.slice(2);
const redact = (text) => (key ? String(text).split(key).join('[key]') : String(text));

if (!key) {
  console.error('refused: CAMP_CONSOLE_KEY is required (never falls back to OAuth or subscription)');
  process.exit(2);
}
if (!payloadPath || !sdkDir) {
  console.error('usage: node credits-card-runner.mjs <payloadJsonPath> <sdkDir>');
  process.exit(2);
}

let payload;
try {
  payload = JSON.parse(readFileSync(payloadPath, 'utf8'));
} catch (e) {
  console.error(`refused: invalid payload json: ${redact(e?.message ?? e)}`);
  process.exit(2);
}

const cardId = typeof payload?.id === 'string' ? payload.id.trim() : '';
const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
const description = typeof payload?.description === 'string' ? payload.description.trim() : '';
const brief = typeof payload?.brief === 'string' ? payload.brief.trim() : '';
const cwd = typeof payload?.cwd === 'string' ? payload.cwd.trim() : '';
const mode = typeof payload?.mode === 'string' ? payload.mode.trim() : 'readonly';
const model = typeof payload?.model === 'string' && payload.model.trim() ? payload.model.trim() : DEFAULT_MODEL;
const maxBudgetUsd = typeof payload?.maxBudgetUsd === 'number' && Number.isFinite(payload.maxBudgetUsd) && payload.maxBudgetUsd > 0
  ? payload.maxBudgetUsd
  : DEFAULT_MAX_BUDGET_USD;
const maxTurns = typeof payload?.maxTurns === 'number' && Number.isInteger(payload.maxTurns) && payload.maxTurns > 0
  ? payload.maxTurns
  : DEFAULT_MAX_TURNS;

if (!cardId || !title) {
  console.error('refused: payload requires non-empty id and title');
  process.exit(2);
}
if (!VALID_MODES.has(mode)) {
  console.error(`refused: invalid mode "${mode}" (expected readonly or edit)`);
  process.exit(2);
}
if (!cwd || !isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
  console.error(`refused: invalid cwd "${cwd}" (must be an existing absolute directory)`);
  process.exit(2);
}

// Empty isolated HOME and CLAUDE_CONFIG_DIR: no OAuth or subscription credential can be found.
const isolatedHome = mkdtempSync(join(tmpdir(), 'camp-credits-card-home-'));
const claudeConfigDir = join(isolatedHome, '.claude');
mkdirSync(claudeConfigDir, { recursive: true });

const env = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: isolatedHome,
  CLAUDE_CONFIG_DIR: claudeConfigDir,
  ANTHROPIC_API_KEY: key,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1'
};

const tools = mode === 'edit' ? EDIT_TOOLS : READONLY_TOOLS;
const disallowedTools = mode === 'edit' ? EDIT_DISALLOWED : READONLY_DISALLOWED;
const systemPrompt = mode === 'edit'
  ? `You are executing Poke Camp card "${cardId}" in edit mode on promotional API credits. ` +
    'Work only inside the given working directory. Never run git push, never auto-close the card to done, ' +
    'and never print API keys or secrets. End with a concise handoff summary of changes, verification, and any open questions for Boss review.'
  : `You are analyzing Poke Camp card "${cardId}" in readonly mode on promotional API credits. ` +
    'You can only read files (Read, Grep, Glob). Never modify files, never run git push, never auto-close the card to done, ' +
    'and never print API keys or secrets. End with a concise structured summary of findings and recommendations for Boss review.';

const promptParts = [
  `Card ID: ${cardId}`,
  `Title: ${title}`,
  `Mode: ${mode}`,
  description ? `\nDescription:\n${description}` : '',
  brief ? `\nExisting Brief:\n${brief}` : '',
  '\nProduce a concise, actionable handoff summary for Boss review.'
].filter(Boolean);
const prompt = promptParts.join('\n');

try {
  const req = createRequire(join(sdkDir, 'package.json'));
  const { query } = await import(pathToFileURL(req.resolve('@anthropic-ai/claude-agent-sdk')).href);
  let sawResult = false;
  for await (const m of query({
    prompt,
    options: {
      model,
      cwd,
      env,
      systemPrompt,
      tools,
      allowedTools: tools,
      disallowedTools,
      permissionMode: 'dontAsk',
      settingSources: [],
      maxTurns,
      maxBudgetUsd,
      persistSession: false
    }
  })) {
    if (m.type !== 'result') continue;
    sawResult = true;
    const text = redact(m.result ?? '');
    console.log(`CARD_RESULT_BEGIN\n${text}\nCARD_RESULT_END`);
    console.log('CREDITS_USAGE ' + JSON.stringify({
      route: 'agent-sdk-card-runner',
      cardId,
      mode,
      model,
      subtype: m.subtype,
      is_error: m.is_error,
      num_turns: m.num_turns,
      ...(m.usage ?? {}),
      cost_usd: m.total_cost_usd
    }));
    if (m.is_error) process.exitCode = 1;
  }
  if (!sawResult) {
    console.log('CREDITS_USAGE ' + JSON.stringify({
      route: 'agent-sdk-card-runner',
      cardId,
      mode,
      model,
      error: 'Agent SDK stream ended without a result message'
    }));
    process.exitCode = 1;
  }
} catch (e) {
  console.log('CREDITS_USAGE ' + JSON.stringify({
    route: 'agent-sdk-card-runner',
    cardId,
    mode,
    model,
    error: redact(e?.message ?? String(e)).slice(0, 300)
  }));
  process.exitCode = 1;
} finally {
  try { rmSync(isolatedHome, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
}
