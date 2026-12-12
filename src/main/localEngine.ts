/**
 * The local engine: Claude Code driven by Ollama's Anthropic-compatible endpoint, so a
 * Boss keeps triaging when every premium engine is full. The alias `triage-local` has a
 * 64K context built in; a raw model tag would silently truncate at 4K. Pure helpers
 * here, wired in main/index.ts.
 */

import { passesContextPressure } from '../shared/contextPressure';
import { LOCAL_MODEL } from '../shared/localModel';
import type { ContextRule } from '../shared/triggers';
import { stripAnsi } from './providerLimits';

export { LOCAL_MODEL };
export const LOCAL_BASE_URL = 'http://localhost:11434';
export const LOCAL_LOOPBACK_PORT = 11434;
export const LOCAL_ENTRY = { provider: 'claude', model: LOCAL_MODEL } as const;
const LOCAL_API_TIMEOUT_MS = '600000';
export const LOCAL_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

/** Whether a `--model` value is the local alias. */
export function isLocalModel(model: string | undefined): boolean {
  return model === LOCAL_MODEL;
}

export function retiredLocalWorkerRefusal(): string {
  return 'The local-only triage trial has ended. Clear this worker’s Local-only policy in its settings, choose a supported engine, then start a fresh session; its existing transcript remains available to read.';
}

const CLAUDE_SELECTED_MODEL_ERROR = /^There['’]s an issue with the selected model \(([^()]+)\)\.(?: It may not exist or you may not have access to it\. Run (?:\/model|--model) to pick a different model\.)?$/;
const CLAUDE_API_NOT_FOUND = 'API Error: 404 ';

/** Match Claude's diagnostics in the bounded PTY tail, including across data chunks. */
export function isLocalModelFailure(output: string): boolean {
  for (const line of stripAnsi(output.replace(/\r\n?/g, '\n')).split('\n')) {
    const diagnostic = line.trim();
    if (CLAUDE_SELECTED_MODEL_ERROR.exec(diagnostic)?.[1] === LOCAL_MODEL) return true;
    if (!diagnostic.startsWith(CLAUDE_API_NOT_FOUND)) continue;

    try {
      const error = JSON.parse(diagnostic.slice(CLAUDE_API_NOT_FOUND.length))?.error;
      if (error?.code === 'model_not_found' || error?.message === 'model_not_found') return true;
    } catch { /* The PTY may still be printing the JSON. */ }
  }
  return false;
}

/** Local triage is a per-worker opt-in, never inferred from the model pin. */
export function isLocalOnlyAgent(config: { localOnlyAgents?: unknown }, agentId: string): boolean {
  return Array.isArray(config.localOnlyAgents) && config.localOnlyAgents.includes(agentId);
}

/** Whether a worker may be switched off its current engine during a limit beat. */
export function allowLimitSwitch(config: { localOnlyAgents?: unknown }, agentId: string, canSwitch: boolean): boolean {
  return canSwitch && !isLocalOnlyAgent(config, agentId);
}

/** Per-worker opt-in to keep one PTY warm across idle and card boundaries. */
export function isResidentAgent(config: { residentAgents?: unknown }, agentId: string): boolean {
  return Array.isArray(config.residentAgents) && config.residentAgents.includes(agentId);
}

/** Resident compaction requires a real turn boundary (TodoNudger.canCompact) and zero
 *  in-flight relay inference or pending restart/switch; normal workers keep existing flow. */
export function residentCompactionDecision(input: {
  resident: boolean;
  canCompact: boolean;
  inferenceInFlight: boolean;
  switching?: boolean;
}): boolean {
  if (!input.resident) return true;
  return input.canCompact && !input.inferenceInFlight && !input.switching;
}

/** Whether a resident worker at a safe turn boundary should enqueue an in-place /compact
 *  now based on a measured context reading and the configured compact pressure rule. */
export function shouldTriggerResidentCompaction(input: {
  resident: boolean;
  canCompact: boolean;
  inferenceInFlight: boolean;
  switching?: boolean;
  contextTokens?: number;
  contextLimit?: number;
  model?: string;
  localOnly?: boolean;
  rule: ContextRule;
}): boolean {
  if (!input.resident || !input.rule.enabled) return false;
  if (!residentCompactionDecision(input)) return false;
  if (typeof input.contextTokens !== 'number' || !Number.isFinite(input.contextTokens) || input.contextTokens <= 0) {
    return false;
  }
  return passesContextPressure({
    contextTokens: input.contextTokens,
    contextLimit: input.contextLimit,
    model: input.model,
    localOnly: input.localOnly
  }, input.rule);
}

type LaunchRecipe = { provider: string; command: string; args?: string[]; resume?: boolean; requireResume?: boolean; resumeSessionId?: string };

/** Translate before CLI selection. A previous provider's transcript stays in its own store. */
export function localOnlyRecipe(recipe: LaunchRecipe, previousProvider: string | undefined): LaunchRecipe | null {
  void recipe;
  void previousProvider;
  return null;
}

export function localOnlyLaunchDecision(input: { agentId: string; optedIn: boolean; jailed: boolean; provider: string; model: string | undefined; ollamaHealthy: boolean }): { ok: true } | { ok: false; reason: string } {
  if (!input.optedIn) return { ok: false, reason: 'agent is not opted in to local-only mode' };
  if (!input.jailed) return { ok: false, reason: 'local-only mode requires the agent jail' };
  if (input.provider !== 'claude') return { ok: false, reason: 'local-only mode supports only Claude Code' };
  if (!isLocalModel(input.model)) return { ok: false, reason: `local-only mode requires ${LOCAL_MODEL}` };
  if (!input.ollamaHealthy) return { ok: false, reason: 'Ollama is unavailable' };
  return { ok: true };
}

/** Force an opted-in worker's model to the sole local alias, stripping every prior model flag. */
export function localOnlySpawnArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--model') { i++; continue; }
    if (args[i].startsWith('--model=')) continue;
    out.push(args[i]);
  }
  out.push('--model', LOCAL_MODEL);
  return out;
}

/** Env that points Claude Code at Ollama. ANTHROPIC_API_KEY is emptied so the real key
 *  is never sent to the local server. */
export function localSpawnEnv(jailed = false): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: jailed ? `http://127.0.0.1:${LOCAL_LOOPBACK_PORT}` : LOCAL_BASE_URL,
    ANTHROPIC_AUTH_TOKEN: 'ollama',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: LOCAL_MODEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL: LOCAL_MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL: LOCAL_MODEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: LOCAL_MODEL,
    ANTHROPIC_SMALL_FAST_MODEL: LOCAL_MODEL,
    CLAUDE_CODE_SUBAGENT_MODEL: LOCAL_MODEL,
    API_TIMEOUT_MS: LOCAL_API_TIMEOUT_MS,
    // The ~/.claude SessionStart hooks skip the memory index and vault listing on this.
    CLAUDE_LOCAL: '1'
  };
}

/** Triage reads, edits the outbox, and runs the hive's own small commands; no bare Bash. */
export const LOCAL_ALLOWED_TOOLS = ['Read', 'Grep', 'Glob', 'Write', 'Edit', 'Bash(hive-ack:*)', 'Bash(hive-send:*)', 'Bash(jq:*)', 'Bash(mempalace:*)', 'mcp__camp__*'];

/** Jailed local developer workers run coding/git/test commands inside their bwrap jail
 *  without Boss camp MCP tools or Anthropic-cloud Auto mode. */
export const LOCAL_WORKER_ALLOWED_TOOLS = ['Read', 'Grep', 'Glob', 'Write', 'Edit', 'Bash'];

export type LocalToolProfile = 'triage' | 'worker';

/** Route Boss (even if localOnly) and non-localOnly fallback to the restricted triage
 *  allowlist; only jailed localOnly non-Boss workers get the coding Bash allowlist. */
export function localProfileForAgent(opts: { isGod?: boolean; localOnly?: boolean }): LocalToolProfile {
  return opts.localOnly && !opts.isGod ? 'worker' : 'triage';
}

/** Every tool schema is sent in full to Ollama (no deferral) and costs startup time per
 *  token, so a local agent gets only the built-ins it uses. */
export const LOCAL_TOOLS = 'Read,Grep,Glob,Bash,Edit,Write';
/** The one MCP server a local Boss needs: the camp card tools. */
const LOCAL_MCP_SERVER = 'camp';

/** Permission flags that would widen a local agent past its allowlist. Auto mode also
 *  fails locally: its classifier calls Anthropic. */
const WIDENING_FLAGS = new Set(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions']);
const VALUE_FLAGS = new Set(['--permission-mode', '--allowedTools', '--allowed-tools', '--tools']);
const VALUE_FLAG_PREFIXES = [...VALUE_FLAGS].map((f) => `${f}=`);
/** MCP and browser flags the local launch rebuilds; `--mcp-config <path>` form takes a value. */
const MCP_FLAGS = new Set(['--strict-mcp-config', '--chrome']);

/** A copy of an MCP config holding only the camp server. */
export function localMcpConfig(cfg: unknown): { mcpServers: Record<string, unknown> } {
  const servers = (cfg as { mcpServers?: Record<string, unknown> } | undefined)?.mcpServers;
  const camp = servers?.[LOCAL_MCP_SERVER];
  return { mcpServers: camp === undefined ? {} : { [LOCAL_MCP_SERVER]: camp } };
}

/** The args a local agent launches with: any auto/bypass stance dropped, the dontAsk
 *  permission mode (auto-denies non-allowlisted tools instead of prompting), the explicit
 *  allowlist for `profile` (`triage` for Boss, `worker` for jailed local-only workers),
 *  the trimmed tool set and a strict MCP config limited to `mcpPath` when provided. */
export function localSpawnArgs(args: readonly string[], mcpPath?: string, profile: LocalToolProfile = 'triage'): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (WIDENING_FLAGS.has(a) || MCP_FLAGS.has(a) || a.startsWith('--mcp-config=')) continue;
    if (a === '--mcp-config') { i++; continue; }
    if (VALUE_FLAGS.has(a)) { i++; continue; }
    if (VALUE_FLAG_PREFIXES.some((p) => a.startsWith(p))) continue;
    out.push(a);
  }
  const allowedTools = profile === 'worker' ? LOCAL_WORKER_ALLOWED_TOOLS : LOCAL_ALLOWED_TOOLS;
  out.push('--permission-mode', 'dontAsk', '--allowedTools', allowedTools.join(','), '--tools', LOCAL_TOOLS, '--strict-mcp-config');
  if (mcpPath) out.push(`--mcp-config=${mcpPath}`);
  return out;
}

export interface LocalHealth { ok: boolean; reason?: string }
type FetchLike = (url: string) => Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>;

/** Ollama answers and has the alias. Never throws. */
export async function checkLocalEngine(fetcher: FetchLike): Promise<LocalHealth> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetcher(`${LOCAL_BASE_URL}/api/tags`);
  } catch {
    return { ok: false, reason: `Ollama is not answering at ${LOCAL_BASE_URL}` };
  }
  if (!res.ok) return { ok: false, reason: `Ollama answered ${res.status ?? 'an error'} at ${LOCAL_BASE_URL}` };
  let models: unknown;
  try { models = ((await res.json()) as { models?: unknown }).models; } catch { models = undefined; }
  const names = Array.isArray(models) ? models.map((m) => String((m as { name?: unknown })?.name ?? '')) : [];
  if (!names.some((n) => n === LOCAL_MODEL || n === `${LOCAL_MODEL}:latest`)) {
    return { ok: false, reason: `Ollama has no ${LOCAL_MODEL} model; run claude-local --build` };
  }
  return { ok: true };
}

/** Last known health, logging only when it changes. Unknown counts as down. */
export function createLocalHealth(
  log: (row: { kind: string; reason?: string }) => void,
  now: () => number = Date.now
) {
  let state: boolean | undefined;
  let failureUntil = 0;
  return {
    usable: (): boolean => state === true,
    record(h: LocalHealth): void {
      if (h.ok && now() < failureUntil) return;
      if (h.ok) failureUntil = 0;
      if (state === h.ok) return;
      state = h.ok;
      log(h.ok ? { kind: 'local-engine-up' } : { kind: 'local-engine-down', ...(h.reason ? { reason: h.reason } : {}) });
    },
    requestFailed(reason: string): boolean {
      const at = now();
      if (at < failureUntil) return false;
      failureUntil = at + LOCAL_FAILURE_COOLDOWN_MS;
      state = false;
      log({ kind: 'local-engine-down', reason });
      return true;
    }
  };
}
