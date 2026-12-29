/** Headless Camp helper. Keep this module Electron-free for the stdio MCP entry point. */
import { sessionFolderGone } from './sessionFolder';
import type { AgentModelEntry } from '../shared/modelEntry';
import { LOCAL_MODEL } from '../shared/localModel';
import { redactSecrets } from '../shared/redactSecrets';
import { DEFAULT_EFFORT, type EffortLevel } from '../shared/effort';
import { isLimitText, parseResetTime, stripAnsi } from './providerLimits';
import { REQUEST_JOB_TOOL, fileJobRequest, requestJobTool } from './jobRequest';

export const CLAUDE_HELPER_TOOL = 'claude_helper';
/** Cheap models a Claude worker's helper and a card's exploration run on (card 2479): its own model would save nothing per token. */
export const HELPER_MODEL_FAST = 'claude-haiku-5-5';
export const HELPER_MODEL_CAPABLE = 'claude-sonnet-5-6';
/** Code and design reading needs judgment (Sonnet); the other kinds are lookups (Haiku). */
const CAPABLE_KINDS: ReadonlySet<string> = new Set(['code', 'design', 'coverage']);
export function helperModelForKind(kind?: string): string {
  return kind === undefined || CAPABLE_KINDS.has(kind) ? HELPER_MODEL_CAPABLE : HELPER_MODEL_FAST;
}
/** A Claude worker's helper plan: one Claude candidate pinned to the cheap model for its step kind. */
export function claudeWorkerHelperPlan(kind?: string): HelperPlan {
  return { candidates: [{ provider: 'claude', model: helperModelForKind(kind) }] };
}
/** What one helper run spent, read from the claude CLI's json result. timedOut: the run was killed before its result line. */
export interface HelperUsage { model: string; input: number; output: number; cacheRead: number; cacheCreation: number; usd: number; timedOut?: true; /** tool_use blocks the run made (card 2494); unset when none */ calls?: number }
export function helperUsageOf(stdout: string, fallbackModel = ''): HelperUsage | undefined {
  const data = parseResultLine(stdout);
  const u = data?.usage as Record<string, unknown> | undefined;
  if (!u || typeof u !== 'object') return undefined;
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const models = data?.modelUsage && typeof data.modelUsage === 'object' ? Object.keys(data.modelUsage as object) : [];
  return {
    model: models[0] ?? fallbackModel,
    input: n(u.input_tokens), output: n(u.output_tokens),
    cacheRead: n(u.cache_read_input_tokens), cacheCreation: n(u.cache_creation_input_tokens),
    usd: n(data?.total_cost_usd)
  };
}
export type HelperMode = 'read' | 'run';
/** The modes claudeHelperArgv builds: 'edit' adds the Edit tool (and nothing that runs a command) for a harness-supervised resolver. */
export type HelperArgvMode = HelperMode | 'edit';
export interface HelperArgv { command: string; args: string[]; local?: boolean }
/** `signal` aborts the run: the child is killed and the run resolves with whatever stdout it had buffered. */
export type HelperRun = (argv: HelperArgv, cwd: string, opts?: { signal?: AbortSignal }) => Promise<{ code: number | null; stdout: string; stderr?: string }>;
export interface HelperCandidate {
  provider: 'claude' | 'codex';
  model?: string;
  local?: boolean;
  capability?: 'inspection-v1';
}
export const HELPER_REASON_CODES = [
  'session_unavailable', 'local_only', 'credits_only', 'agent_ineligible', 'walk_blocked',
  'claude_cli_unavailable', 'claude_unavailable', 'claude_run_sandbox_unavailable',
  'codex_network_jail_unavailable', 'codex_command_unavailable',
  'codex_model_unsupported', 'codex_inspection_unavailable',
  'codex_run_mode_unsupported'
] as const;
export type HelperReasonCode = typeof HELPER_REASON_CODES[number];
export interface HelperPlan { candidates: HelperCandidate[]; reason?: string; reasonCodes?: HelperReasonCode[]; codexCommand?: string; effort?: EffortLevel }
interface HelperRefusal { label: string; resetAtMs?: number }
const HELPER_LIMIT_TEXT = /hit your (?:(?:usage|weekly|daily|session|5-hour|five-hour) )?limit|\b429\b.*\brate.limit\b/i;
export const CODEX_READ_LIMITATION = 'Codex read/search-only mode requires a supported Codex model, CLI 0.172.0, and a network-jailed Linux session with a personal Codex login';
const CODEX_RUN_LIMITATION = 'Codex helper is excluded from run mode because it cannot isolate temp output from project/config writes';
export const HELPER_READ_GUIDANCE = `No eligible Claude provider for read mode; ${CODEX_READ_LIMITATION}`;

function planRefusalDetails(plan: HelperPlan): string {
  const gates = Array.isArray(plan.reasonCodes)
    ? [...new Set(plan.reasonCodes.filter((code): code is HelperReasonCode => HELPER_REASON_CODES.includes(code as HelperReasonCode)))].slice(0, 8)
    : [];
  const gateSummary = gates.length ? ` (gates: ${gates.join(', ')})` : '';
  const guidance = plan.reason && SAFE_PLAN_GUIDANCE.has(plan.reason) ? `. ${plan.reason}` : '';
  return gateSummary + guidance;
}

/** Room for one CLI error line; a longer one is cut, not dropped. */
const FAILURE_DETAIL_MAX = 300;

/** A line that names an error, as Node and Bun print it. Anchored, so a crash's quoted source line does not match. */
const ERROR_LINE = /^(?:Uncaught )?(?:\w*Error|error|panic)(?: \[\w+\])?:/;

/** Why a helper run failed: the CLI's own error result, else its stderr's error line or last line. Credentials are redacted. */
function failureDetail(out: { stdout: string; stderr?: string }): string {
  const data = parseResultLine(out.stdout);
  const reported = data?.is_error && typeof data.result === 'string' ? data.result : '';
  const lines = stripAnsi(out.stderr ?? '').trimEnd().split('\n');
  const stderrLine = [...lines].reverse().find((line) => ERROR_LINE.test(line)) ?? lines[lines.length - 1];
  const text = redactSecrets(reported || stderrLine).replace(/\s+/g, ' ').trim();
  return text ? `: ${text.slice(0, FAILURE_DETAIL_MAX)}` : '';
}

const READ_TOOLS = ['Read', 'Grep', 'Glob'];
const NEVER_TOOLS = ['Edit', 'Write', 'NotebookEdit', 'Agent', 'WebFetch', 'WebSearch'];
const CLAUDE_READ_SETTINGS = { disableClaudeAiConnectors: true, disableAllHooks: true };
const CLAUDE_RUN_SETTINGS = {
  ...CLAUDE_READ_SETTINGS,
  sandbox: {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    filesystem: { denyWrite: ['/'] },
    network: { allowedDomains: [], allowUnixSockets: [], allowLocalBinding: false }
  }
};

/** stream: print stream-json lines (needs --verbose) so a killed run still shows the usage of each turn it finished.
 *  readDirs: absolute folders outside the cwd the helper may also read (read mode only: --add-dir widens the workspace the other modes act on). */
export function claudeHelperArgv(o: { task: string; model?: string; mode?: HelperArgvMode; local?: boolean; stream?: boolean; editRoot?: string; effort?: EffortLevel; readDirs?: string[] }): HelperArgv {
  const run = o.mode === 'run';
  const edit = o.mode === 'edit';
  const readDirs = o.readDirs ?? [];
  if (readDirs.length && (run || edit)) throw new Error('readDirs is for read mode only');
  if (edit && !(o.editRoot && o.editRoot.startsWith('/') && !/[,()*]/.test(o.editRoot))) throw new Error('edit mode needs editRoot: the absolute real path of the one tree it may edit');
  // Plain `Edit` reaches any path; the rule form (two slashes, then the absolute path) confines it to the tree.
  const editRule = `Edit(/${o.editRoot}/**)`;
  const allowed = run ? [...READ_TOOLS, 'Bash'] : edit ? [...READ_TOOLS, editRule] : READ_TOOLS;
  const tools = edit ? [...READ_TOOLS, 'Edit'] : allowed;
  const denied = run ? NEVER_TOOLS : edit ? [...NEVER_TOOLS.filter((tool) => tool !== 'Edit'), 'Bash'] : [...NEVER_TOOLS, 'Bash'];
  return {
    command: 'claude',
    ...(o.local ? { local: true } : {}),
    args: [
      '-p',
      ...(o.model ? ['--model', o.model] : []),
      ...(o.stream ? ['--output-format', 'stream-json', '--verbose'] : ['--output-format', 'json']),
      '--safe-mode', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--no-session-persistence', '--permission-mode', 'dontAsk',
      '--settings', JSON.stringify({ ...(run ? CLAUDE_RUN_SETTINGS : CLAUDE_READ_SETTINGS), effortLevel: o.effort ?? DEFAULT_EFFORT }),
      ...(o.effort === 'max' ? ['--effort', 'max'] : []),
      ...readDirs.flatMap((dir) => ['--add-dir', dir]),
      '--tools', tools.join(','),
      '--allowedTools', allowed.join(','),
      '--disallowedTools', denied.join(','),
      '--', o.task
    ]
  };
}

/** Keep Claude first and follow Camp's walk within each eligible provider. */
export function helperCandidatesFromWalk(
  walk: ReadonlyArray<{ entry: AgentModelEntry }>,
  options: {
    isAvailable: (entry: AgentModelEntry) => boolean;
    localOnly?: boolean;
    localHealthy?: boolean;
    mode?: HelperMode;
    codexReadReady?: boolean;
  }
): HelperCandidate[] {
  if (options.localOnly) {
    const local = { provider: 'claude', model: LOCAL_MODEL, local: true } as const;
    return options.localHealthy && options.isAvailable(local) ? [local] : [];
  }
  const eligible = walk.find(({ entry }) => entry.provider === 'claude' && entry.model
    && entry.model !== LOCAL_MODEL && options.isAvailable(entry));
  const candidates: HelperCandidate[] = eligible ? [{ provider: 'claude', model: eligible.entry.model }] : [];
  if (options.mode === 'read' && options.codexReadReady) {
    const codex = walk.find(({ entry }) => entry.provider === 'codex' && entry.model && options.isAvailable(entry));
    if (codex) candidates.push({ provider: 'codex', model: codex.entry.model, capability: 'inspection-v1' });
  }
  return candidates;
}

/** Provider gate outcomes for diagnostics. Codes are a closed set and capped. */
export function planHelperCandidatesFromWalk(
  walk: ReadonlyArray<{ entry: AgentModelEntry }>,
  options: Parameters<typeof helperCandidatesFromWalk>[1] & {
    availability?: Record<string, 'available' | 'cli_missing' | 'quota_or_policy'>;
    claudeRunReady?: boolean;
    codexModelSupported?: boolean;
    codexNetworkJailAvailable?: boolean;
    codexCommandAvailable?: boolean;
  }
): { candidates: HelperCandidate[]; reasonCodes: HelperReasonCode[] } {
  const candidates = helperCandidatesFromWalk(walk, options);
  const codes: HelperReasonCode[] = [];
  const add = (code: HelperReasonCode) => { if (!codes.includes(code) && codes.length < 8) codes.push(code); };
  const claude = walk.some(({ entry }) => entry.provider === 'claude' && entry.model && entry.model !== LOCAL_MODEL);
  if (claude && !candidates.some((c) => c.provider === 'claude')) {
    if (options.mode === 'run' && options.claudeRunReady === false) add('claude_run_sandbox_unavailable');
    else if (options.availability?.claude === 'cli_missing') add('claude_cli_unavailable');
    else if (options.availability?.claude === 'quota_or_policy') add('claude_unavailable');
    else add('claude_unavailable');
  }
  const codex = walk.some(({ entry }) => entry.provider === 'codex' && entry.model);
  if (codex && !candidates.some((c) => c.provider === 'codex')) {
    if (options.mode !== 'read') add('codex_run_mode_unsupported');
    else if (options.codexNetworkJailAvailable === false) add('codex_network_jail_unavailable');
    else if (options.codexCommandAvailable === false) add('codex_command_unavailable');
    else if (options.codexModelSupported === false) add('codex_model_unsupported');
    else add('codex_inspection_unavailable');
  }
  return { candidates, reasonCodes: codes };
}

export function helperRunCapabilityReason(o: {
  platform: string;
  hasBwrap?: boolean;
  hasSocat?: boolean;
}): string {
  const missing: string[] = [];
  if (o.platform === 'linux') {
    if (o.hasBwrap === false) missing.push('bwrap');
    if (o.hasSocat === false) missing.push('socat');
  }
  if (missing.length > 0) {
    return `Claude run mode on Linux requires ${missing.join(' and ')} for sandboxed command execution; ${CODEX_RUN_LIMITATION}`;
  }
  return `No eligible Claude provider for run mode; ${CODEX_RUN_LIMITATION}`;
}

// Socket replies may carry arbitrary prose. Render only exact planner templates.
const SAFE_PLAN_GUIDANCE = new Set([
  HELPER_READ_GUIDANCE,
  helperRunCapabilityReason({ platform: 'linux' }),
  helperRunCapabilityReason({ platform: 'linux', hasBwrap: false }),
  helperRunCapabilityReason({ platform: 'linux', hasSocat: false }),
  helperRunCapabilityReason({ platform: 'linux', hasBwrap: false, hasSocat: false })
]);

/** The `result` text of `claude -p --output-format json`. */
export function helperConclusion(stdout: string): { ok: boolean; text: string } {
  try {
    const j = JSON.parse(stdout) as { result?: unknown; is_error?: unknown };
    const text = typeof j.result === 'string' ? j.result : '';
    if (j.is_error === true || !text) return { ok: false, text: text || 'the Claude helper returned no result' };
    return { ok: true, text };
  } catch {
    return { ok: false, text: 'the Claude helper returned invalid JSON' };
  }
}

function refusalText(value: unknown): HelperRefusal | undefined {
  if (typeof value !== 'string') return undefined;
  const message = stripAnsi(value);
  if (!isLimitText(message) && !HELPER_LIMIT_TEXT.test(message)) return undefined;
  // Forward a fixed label and a parsed reset time, never arbitrary provider output.
  return { label: /weekly/i.test(message) ? 'weekly limit' : 'usage limit', resetAtMs: parseResetTime(message, Date.now()) };
}

function claudeRefusal(result: Record<string, unknown> | undefined): HelperRefusal | undefined {
  if (result?.is_error !== true) return undefined;
  if (result.num_turns === 0) return refusalText(result.result);
  // Claude Code counts the first rejected API request as one turn. Zero usage
  // in that sole turn distinguishes this from a quota error after tool work.
  const usage = result.usage as { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } | undefined;
  if (result.num_turns === 1 && result.terminal_reason === 'api_error' && result.api_error_status === 429
      && usage?.input_tokens === 0 && usage.output_tokens === 0
      && usage.cache_creation_input_tokens === 0 && usage.cache_read_input_tokens === 0) return refusalText(result.result);
  return undefined;
}

/**
 * Read `claude -p --output-format stream-json --verbose` output, whole or cut short by a kill. With a result line,
 * its conclusion and usage; without one, the summed usage of the assistant turns seen (each message id counted once,
 * since the CLI repeats a message per content block) and a failed conclusion. Unparseable (truncated) lines are skipped.
 */
export function helperStreamOf(stdout: string, fallbackModel = ''): { conclusion: { ok: boolean; text: string }; usage?: HelperUsage } {
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const calls = helperToolCalls(lines);
  const withCalls = (u?: HelperUsage): HelperUsage | undefined => (u && calls ? { ...u, calls } : u);
  const result = lines.find((l) => parseResultLine(l)?.type === 'result');
  if (result) return { conclusion: helperConclusion(result), usage: withCalls(helperUsageOf(result, fallbackModel)) };
  const turns = new Map<string, { model?: string; usage: Record<string, unknown> }>();
  for (const line of lines) {
    const data = parseResultLine(line);
    const message = data?.type === 'assistant' ? data.message as Record<string, unknown> | undefined : undefined;
    const usage = message?.usage as Record<string, unknown> | undefined;
    if (!message || !usage || typeof usage !== 'object') continue;
    const id = typeof message.id === 'string' ? message.id : `turn-${turns.size}`;
    turns.set(id, { model: typeof message.model === 'string' ? message.model : undefined, usage });
  }
  const conclusion = { ok: false, text: 'the Claude helper stopped before its result' };
  if (!turns.size) return { conclusion };
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const usage: HelperUsage = { model: fallbackModel, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, usd: 0 };
  for (const t of turns.values()) {
    if (!usage.model && t.model) usage.model = t.model;
    usage.input += n(t.usage.input_tokens); usage.output += n(t.usage.output_tokens);
    usage.cacheRead += n(t.usage.cache_read_input_tokens); usage.cacheCreation += n(t.usage.cache_creation_input_tokens);
  }
  const first = [...turns.values()].find((t) => t.model)?.model;
  if (first) usage.model = first;
  return { conclusion, usage: withCalls(usage) };
}

/** The run's tool_use blocks, each once: the CLI repeats an assistant message per content block. */
function helperToolCalls(lines: string[]): number {
  const ids = new Set<string>();
  for (const line of lines) {
    const data = parseResultLine(line);
    const content = data?.type === 'assistant' ? (data.message as Record<string, unknown> | undefined)?.content : undefined;
    if (!Array.isArray(content)) continue;
    for (const b of content as Array<Record<string, unknown>>) {
      if (b?.type === 'tool_use') ids.add(typeof b.id === 'string' ? b.id : `anon-${ids.size}`);
    }
  }
  return ids.size;
}

function parseResultLine(line: string): Record<string, unknown> | undefined {
  try {
    const data: unknown = JSON.parse(line);
    return data && typeof data === 'object' ? data as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

export function getHelperMcpTools(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  return [{
    name: CLAUDE_HELPER_TOOL,
    description: 'Hand bulk reading to a Camp helper (sweeping files or logs, broad greps, long docs, a test run reported verbatim) and get back only its conclusion. It runs in your working folder and cannot edit files. mode "read" (default) reads and searches; mode "run" also lets it run shell commands such as a test suite. Give it a self-contained task: it sees none of your conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The complete task and what to report back.' },
        mode: { type: 'string', enum: ['read', 'run'], description: 'read (default) or run (adds shell commands).' }
      },
      required: ['task']
    }
  }, requestJobTool()];
}

export async function handleHelperMcpCall(name: string, args: Record<string, unknown>, deps: {
  run: HelperRun;
  /** The agent's hive folder, where request_job files its request (card 2493). */
  agentDir?: string;
  cwd: string;
  /** The folder the session was launched in; the server passes it so a call from a vanished one says so. */
  sessionFolder?: string;
  resolvePlan: (mode: HelperMode) => Promise<HelperPlan>;
  inspectWithCodex?: (task: string, model: string, command: string | undefined, effort?: EffortLevel) => Promise<string | undefined>;
  onUsage?: (usage: HelperUsage) => Promise<void>;
  onRefusal?: (candidate: HelperCandidate, reason: string, resetAtMs?: number) => Promise<void>;
}): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
  if (name === REQUEST_JOB_TOOL) {
    if (!deps.agentDir) return fail('request_job needs the agent folder (AGENT_DIR)');
    const filed = fileJobRequest(deps.agentDir, args, Date.now());
    return filed.ok ? { content: [{ type: 'text' as const, text: filed.text }] } : fail(filed.text);
  }
  if (name !== CLAUDE_HELPER_TOOL) return fail(`unknown tool ${name}`);
  const task = typeof args.task === 'string' ? args.task.trim() : '';
  if (!task) return fail('claude_helper needs a "task"');
  const gone = deps.sessionFolder === undefined ? undefined : sessionFolderGone(deps.sessionFolder);
  if (gone) return fail(gone);
  const mode: HelperMode = args.mode === 'run' ? 'run' : 'read';
  let plan: HelperPlan;
  try { plan = await deps.resolvePlan(mode); }
  catch (err) {
    const detail = err instanceof Error && err.message ? err.message : '';
    return fail(detail || 'Camp helper availability is unavailable');
  }
  const candidate = plan.candidates.find((c) => c.provider === 'claude');
  const fallbackIn = (current: HelperPlan) => mode === 'read' && deps.inspectWithCodex
    && !current.candidates.some((c) => c.local)
    ? current.candidates.find((c) => c.provider === 'codex' && c.capability === 'inspection-v1' && c.model)
    : undefined;
  const inspect = async (model: string, command: string | undefined) => {
    try {
      const text = await deps.inspectWithCodex?.(task, model, command, plan.effort);
      if (text) return { content: [{ type: 'text' as const, text }] };
    } catch { /* Provider output can contain authentication and config diagnostics. */ }
    return fail('The Codex inspection helper could not complete the read');
  };
  const fallback = fallbackIn(plan);
  if (!candidate) {
    if (fallback?.model) return inspect(fallback.model, plan.codexCommand);
    if (plan.reason || plan.reasonCodes?.length) return fail(`No eligible Camp helper provider${planRefusalDetails(plan)}`);
    if (plan.candidates.some((c) => c.provider === 'codex')) {
      return fail(mode === 'run' ? CODEX_RUN_LIMITATION : CODEX_READ_LIMITATION);
    }
    return fail('No eligible Camp helper provider');
  }
  const argv = claudeHelperArgv({ ...candidate, task, mode, effort: plan.effort });
  let out: Awaited<ReturnType<HelperRun>>;
  try { out = await deps.run(argv, deps.cwd); }
  catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return fail(`The Claude helper could not start${code ? ` (${code})` : ''}`);
  }
  const conclusion = helperConclusion(out.stdout);
  const usage = helperUsageOf(out.stdout, candidate.model ?? '');
  if (usage) { try { await deps.onUsage?.(usage); } catch { /* A ledger miss never fails the read. */ } }
  if (out.code === 0 && conclusion.ok) return { content: [{ type: 'text', text: conclusion.text }] };
  const refusal = claudeRefusal(parseResultLine(out.stdout));
  if (!refusal || out.code === null) return fail(`The claude helper failed (exit ${out.code ?? 'by signal'})${failureDetail(out)}`);
  try { await deps.onRefusal?.(candidate, refusal.label, refusal.resetAtMs); } catch { /* Preserve the refusal if Camp disconnects. */ }
  if (fallback) {
    // Quota and the caller's network eligibility can change during the Claude request.
    try {
      const current = await deps.resolvePlan(mode);
      const eligible = fallbackIn(current);
      if (eligible?.model) return inspect(eligible.model, current.codexCommand);
      return fail(`The claude helper reached its ${refusal.label}${planRefusalDetails(current)}`);
    } catch { /* Preserve the Claude refusal if the plan cannot be refreshed. */ }
  }
  return fail(`The claude helper reached its ${refusal.label}${planRefusalDetails(plan)}`);
}
