/**
 * How a god-hired worker's spawn request becomes an executable + argv, as a
 * pure function: this exact translation silently killed real workers for days
 * while reporting success, which is what earned it a unit test.
 */
import { type AgentProvider, autoModeFlagForProvider, hasAutoModeStance, inferAgentProvider, normalizeAgentProvider, providerPreset } from '../shared/agentProvider';
import { tokenizeCommand } from '../shared/commandLine';
import { hasExactBossBudget } from '../shared/contextPressure';
import { liftOffSonnet, type ModelTiers } from '../shared/modelTiers';
import { isSonnetOrBelow, sonnetRefusal, type NoSonnetWork } from '../shared/noSonnet';
import type { ContextRule } from '../shared/triggers';
import { CLAUDE_AUTOCOMPACT_BUFFER_TOKENS, CLAUDE_MIN_AUTO_COMPACT_WINDOW, MIN_AUTO_COMPACT_AT, MAX_AUTO_COMPACT_AT, DEFAULT_WORKER_COMPACT_AT } from '../shared/autoCompact';

/** Run on the finished launch env, after the local engine and credits layers, so the settings file carries what the launch really uses. */
export { withSettingsEnv } from './launchSettingsEnv';

export interface WorkerLaunch {
  /** The executable name alone — what the PTY layer resolves and spawns. */
  bin: string;
  /** Everything else, in argv form, model flag included when applicable. */
  args: string[];
  /** The full effective command line, for display and floor cards. */
  command: string;
  env: Record<string, string>;
}

/** Model a worker's subagents run on. Set in the launch env because a subagent without
 *  an explicit model otherwise follows the worker (Explore calls ran on Opus under Opus
 *  workers); the env var outranks the Agent tool's own model choice. */
export const WORKER_SUBAGENT_MODEL = 'sonnet';

export function workerContextEnv(provider: AgentProvider, isGod = false, agentId?: string,
  /** The configured worker default (config.contextLimits.workers). */
  compactAt = DEFAULT_WORKER_COMPACT_AT): Record<string, string> {
  if (provider !== 'claude' || isGod || agentId === 'god') return {};
  return { ...compactAtLaunch('claude', compactAt).env, CLAUDE_CODE_SUBAGENT_MODEL: WORKER_SUBAGENT_MODEL };
}

export { CLAUDE_AUTOCOMPACT_BUFFER_TOKENS, CLAUDE_MIN_AUTO_COMPACT_WINDOW, MIN_AUTO_COMPACT_AT, MAX_AUTO_COMPACT_AT };

/** The Claude auto-compact window that makes the CLI compact at the Boss budget
 *  (contextTrigger.compact.bossMinContextTokens), or undefined when the rule is off or has none. */
export function bossAutoCompactWindow(rule: ContextRule | undefined): number | undefined {
  if (!rule?.enabled || !hasExactBossBudget(rule)) return undefined;
  return Math.max(Math.round(rule.bossMinContextTokens! + CLAUDE_AUTOCOMPACT_BUFFER_TOKENS), CLAUDE_MIN_AUTO_COMPACT_WINDOW);
}

/** What a Boss launch adds so its own CLI compacts at the Boss budget. The hourly /compact
 *  trigger only checks the budget on its tick, so without this the Boss grows past it between ticks. */
export function bossCompactLaunch(provider: AgentProvider, rule: ContextRule | undefined): { env: Record<string, string>; args: string[] } {
  const window = bossAutoCompactWindow(rule);
  if (window === undefined) return { env: {}, args: [] };
  if (provider === 'claude') return { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window) }, args: [] };
  if (provider === 'codex') return { env: {}, args: ['-c', `model_auto_compact_token_limit=${Math.round(rule!.bossMinContextTokens!)}`] };
  return { env: {}, args: [] };
}

/** What one agent's own auto-compact point (config.agentAutoCompactAt) adds to its launch. */
export function compactAtLaunch(provider: AgentProvider, compactAt: number): { env: Record<string, string>; args: string[] } {
  if (provider === 'claude') return { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(Math.max(Math.round(compactAt + CLAUDE_AUTOCOMPACT_BUFFER_TOKENS), CLAUDE_MIN_AUTO_COMPACT_WINDOW)) }, args: [] };
  if (provider === 'codex') return { env: {}, args: ['-c', `model_auto_compact_token_limit=${Math.round(compactAt)}`] };
  return { env: {}, args: [] };
}

/** The context-window launch settings for one spawn, merged onto its env and argv: the worker
 *  cap for a Claude worker, and for the Boss the launch that compacts at the Boss budget.
 *  Codex reads `-c` as a root option, so the Boss argv goes before any prompt or subcommand. */
export function contextLaunch(
  opts: { env?: Record<string, string>; args?: string[]; id?: string; hive?: { isGod?: boolean; id?: string } },
  provider: AgentProvider,
  compactRule: ContextRule | undefined,
  /** This agent's own auto-compact point; wins over the worker cap and the Boss budget. */
  compactAt?: number,
  /** The configured worker default; unset keeps DEFAULT_WORKER_COMPACT_AT. */
  workerCompactAt?: number
): { env: Record<string, string>; args: string[] } {
  const env = { ...(opts.env ?? {}), ...workerContextEnv(provider, opts.hive?.isGod, opts.hive?.id ?? opts.id, workerCompactAt) };
  const args = opts.args ?? [];
  const launch = compactAt !== undefined
    ? compactAtLaunch(provider, compactAt)
    : opts.hive?.isGod ? bossCompactLaunch(provider, compactRule) : { env: {}, args: [] };
  return { env: { ...env, ...launch.env }, args: [...launch.args, ...args] };
}

/** The boundary for work that never runs on Sonnet (shared/noSonnet.ts): every launch passes it,
 *  so a resume, a default model or a kept session cannot bring Sonnet back. The model flag may sit
 *  in the argv or in a hired agent's command line. */
export function launchOffSonnet(
  launch: { command: string; args: string[] },
  provider: AgentProvider,
  tiers: ModelTiers,
  work: NoSonnetWork | undefined
): { command: string; args: string[]; lifted?: { from: string; to: string } } | { error: string } {
  if (!work) return launch;
  const inLine = /(--model[ =])("[^"]*"|'[^']*'|\S+)/.exec(launch.command);
  const at = launch.args.findIndex((a) => a === '--model' || a.startsWith('--model='));
  const inArgs = at < 0 ? undefined : launch.args[at] === '--model' ? launch.args[at + 1] : launch.args[at].slice('--model='.length);
  const model = inArgs ?? inLine?.[2].replace(/^["']|["']$/g, '');
  if (!isSonnetOrBelow({ provider, model })) return launch;
  const up = liftOffSonnet(tiers, { provider, ...(model ? { model } : {}) });
  if (!up?.model) return { error: `${sonnetRefusal(work)}, and no ${provider} model sits on a tier above it: add one in Models` };
  const args = [...launch.args];
  if (at >= 0) args.splice(at, args[at] === '--model' ? 2 : 1, '--model', up.model);
  else if (!inLine) args.push('--model', up.model);
  const command = inLine ? launch.command.replace(inLine[0], () => `${inLine[1]}${up.model}`) : launch.command;
  return { command, args, lifted: { from: model ?? 'the default model', to: up.model } };
}

export function buildWorkerLaunch(opts: {
  /** `command` from the spawn request — god authors a full command LINE. */
  requestCommand?: unknown;
  requestProvider?: unknown;
  /** Separate `model` field from the request, if any. */
  requestModel?: unknown;
  defaultCommand?: string;
  /** The app's auto (skip-permissions) setting. */
  autoMode: boolean;
  isGod?: boolean;
  agentId?: string;
}): WorkerLaunch {
  // Throws on a request that would launch the wrong CLI; the caller rejects it.
  const requested = typeof opts.requestProvider === 'string' && opts.requestProvider.trim() ? opts.requestProvider.trim() : '';
  const named = normalizeAgentProvider(requested);
  if (requested && !named) throw new Error(`unknown "provider" "${requested}"`);
  // A named provider launches its own CLI; a non-claude request must never land on claude.
  let command =
    typeof opts.requestCommand === 'string' && opts.requestCommand.trim()
      ? opts.requestCommand.trim()
      : named && inferAgentProvider(opts.defaultCommand) !== named
        ? providerPreset(named).defaultCommand
        : (opts.defaultCommand ?? 'claude');
  if (!command) throw new Error(`provider "${named}" has no default command; name one in "command"`);
  if (named && named !== 'claude' && inferAgentProvider(command) === 'claude') {
    throw new Error(`provider "${named}" resolved to the claude CLI (${command}); refusing to fall back to Claude`);
  }
  // Inherit the app's auto (skip-permissions) mode when the request takes no
  // stance of its own: a headless worker has no human to click through tool
  // prompts, so without the flag it stalls at the first ask until the idle
  // reaper kills it. The flag is the PROVIDER'S — a codex worker needs
  // `-a never -s workspace-write`, and claude's --permission-mode
  // would mean nothing to it (an earlier hardcoded-claude version left every
  // non-claude worker stalling; review caught it). An explicit stance in the
  // request still wins: the flag's leading token already present as a TOKEN
  // (not substring — copilot's flag starts with `-s`) means the request chose.
  const provider = inferAgentProvider(command, opts.requestProvider);
  const autoFlag = opts.autoMode ? autoModeFlagForProvider(provider) : '';
  if (autoFlag && !hasAutoModeStance(tokenizeCommand(command), provider)) {
    command += ` ${autoFlag}`;
  }
  // god authors `command` as a full command LINE ("claude --model … --permission-mode …"),
  // but the PTY layer takes ONE executable name (resolveCommand) plus argv — the
  // unsplit line made node-pty exec a binary literally named like the whole
  // string → ENOENT → the worker died within ~1s of spawning while its request
  // archived as .done (this killed both flag-carrying Ryan spawns on 2026-08-16;
  // only the bare-`claude` one lived). Split with the SAME tokenizer the
  // renderer's spawn flows use, and hand the flags over as argv.
  const tokens = tokenizeCommand(command);
  const bin = tokens[0] || command;
  const flags = tokens.slice(1);
  // A separate `model` field only applies when the command line didn't pick a
  // model itself (spawnAgentCore likewise skips its default-model injection
  // when argv already carries --model).
  const model =
    typeof opts.requestModel === 'string' && opts.requestModel.trim() ? opts.requestModel.trim() : '';
  const args = [...flags, ...(model && !flags.includes('--model') ? ['--model', model] : [])];
  return { bin, args, command, env: workerContextEnv(provider, opts.isGod, opts.agentId) };
}
