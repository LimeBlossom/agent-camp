/**
 * Credits-only agents: runs that must draw on exactly the usage they were started
 * on and nothing else. Such a run never falls back to a direct route when its
 * telemetry proxy fails, and is never moved to another engine at a limit: it
 * fails loudly or waits instead.
 */

import type { AgentProvider } from '../shared/agentProvider';
import { engineFor } from './engineChoice';
import { PROVIDER_AUTH_RE } from './ptyEnv';

/** True when `agentId` is on the config's credits-only list. Unset or empty: nobody. */
export function isCreditsOnly(cfg: { creditsOnlyAgents?: string[] }, agentId: string): boolean {
  return Array.isArray(cfg.creditsOnlyAgents) && cfg.creditsOnlyAgents.includes(agentId);
}

/** A credits-only agent could not be routed the way its run requires; the spawn is refused. */
export class CreditsOnlyRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CreditsOnlyRouteError';
  }
}

/** The provider + model a credits-only agent is started on. */
export interface EngineEntry {
  provider: AgentProvider;
  model?: string;
}

/** True when two entries draw on the same usage: the same meter when both have one
 *  (Opus and Sonnet share Claude's; the local model does not), else the same model. */
export function sameEngine(a: EngineEntry, b: EngineEntry): boolean {
  const ea = engineFor(a.provider, a.model);
  const eb = engineFor(b.provider, b.model);
  if (ea && eb) return ea === eb;
  return a.provider === b.provider && a.model === b.model;
}

export type CreditsOnlyVerdict = { ok: true; anchor?: EngineEntry } | { ok: false; reason: string };

/** The one credits-only check every spawn passes: an agent off the list always passes;
 *  one on it needs the hive (its proxy) and the engine it was first started on (its
 *  anchor). A pass returns the anchor to keep, which the first spawn sets. */
export function creditsOnlySpawnCheck(input: {
  creditsOnly: boolean;
  hiveEnabled: boolean;
  anchor: EngineEntry | null | undefined;
  spawning: EngineEntry;
  /** This spawn bills the stored Console key (a credits-only Claude run off the local model). */
  consoleKeyNeeded?: boolean;
  consoleKeyStored?: boolean;
}): CreditsOnlyVerdict {
  if (!input.creditsOnly) return { ok: true };
  if (!input.hiveEnabled) {
    return { ok: false, reason: 'credits-only agent refused: the hive is off, so its run has no telemetry proxy' };
  }
  const { anchor, spawning } = input;
  if (anchor && !sameEngine(anchor, spawning)) {
    return {
      ok: false,
      reason: `credits-only agent refused on ${spawning.provider}/${spawning.model}: it stays on ${anchor.provider}/${anchor.model}`
    };
  }
  if (input.consoleKeyNeeded && !input.consoleKeyStored) {
    return {
      ok: false,
      reason: 'credits-only agent refused: no Console key is stored as apikey:anthropic, and a credits-only run never falls back to the subscription'
    };
  }
  return { ok: true, anchor: anchor ?? spawning };
}

/** The Camp-only env name a credits-only Claude agent's key rides in. Neither the CLI
 *  nor the parent-env strip reads it; the agent's apiKeyHelper prints it. ANTHROPIC_API_KEY
 *  is not used: the TUI asks whether to use it and its default falls back to the subscription. */
export const CREDITS_KEY_ENV = 'CAMP_CONSOLE_KEY';

/** The apiKeyHelper command for a credits-only Claude agent: prints the key from
 *  CREDITS_KEY_ENV and nothing else; an unset name fails the call instead of falling back. */
export function creditsKeyHelper(platform: NodeJS.Platform): string {
  return platform === 'win32'
    ? `powershell -NoProfile -Command "if ($env:${CREDITS_KEY_ENV}) { $env:${CREDITS_KEY_ENV} } else { exit 1 }"`
    : `printenv ${CREDITS_KEY_ENV}`;
}

/** The env a credits-only Claude agent starts with: every other credential and backend
 *  switch removed (subscription token, every ANTHROPIC_*, other providers' keys,
 *  CLAUDE_CODE_USE_*), and the Console key added under CREDITS_KEY_ENV. */
export function creditsOnlyClaudeEnv(env: Record<string, string> | undefined, key: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (k === 'CLAUDE_CODE_OAUTH_TOKEN' || PROVIDER_AUTH_RE.test(k) || /^CLAUDE_CODE_USE_/.test(k)) continue;
    out[k] = v;
  }
  out[CREDITS_KEY_ENV] = key;
  return out;
}

/** Dedupes the Boss mail for a refusal: one per agent and reason until a spawn succeeds. */
export class CreditsOnlyNotices {
  private readonly sent = new Map<string, string>();

  /** True the first time this agent is refused for this reason. */
  first(agentId: string, reason: string): boolean {
    if (this.sent.get(agentId) === reason) return false;
    this.sent.set(agentId, reason);
    return true;
  }

  clear(agentId: string): void {
    this.sent.delete(agentId);
  }
}
