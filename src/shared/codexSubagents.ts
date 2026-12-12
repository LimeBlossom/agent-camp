/** Codex's own subagents switched off for a hive Codex agent (Lime 2026-11-27: Codex agents
 *  open Claude helpers instead). Codex 0.170 enables its multi-agent tools from the model
 *  catalog's `multi_agent_version` whatever `[features]` says, so the agent runs on a copy of
 *  the catalog with that field removed (verified with `codex debug prompt-input`: no
 *  `spawn_agent` tool). The feature flags are set too, for a CLI that honours them. */
import { setTomlTableKey, setTopLevelTomlKey } from './codexSandbox';

/** The stripped catalog's file name inside the agent's CODEX_HOME. */
export const CODEX_SUBAGENT_CATALOG = 'models-no-subagents.json';

const FEATURES = ['multi_agent', 'multi_agent_v2'] as const;

/** A Codex models_cache.json as a `model_catalog_json` file with no model offering
 *  multi-agent tools, or null when the text is not a catalog. */
export function stripSubagentCatalog(cacheText: string): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(cacheText); } catch { return null; }
  const models = (parsed as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return null;
  const out = models.map((m) => {
    if (!m || typeof m !== 'object') return m;
    const { multi_agent_version: _drop, ...rest } = m as Record<string, unknown>;
    return rest;
  });
  return JSON.stringify({ models: out });
}

/** The fetched_at of a models cache, for picking the freshest; -1 when unreadable. */
export function catalogFetchedAt(cacheText: string): number {
  try {
    const t = Date.parse(String((JSON.parse(cacheText) as { fetched_at?: unknown }).fetched_at));
    return Number.isFinite(t) ? t : 0;
  } catch { return -1; }
}

export function disableCodexSubagents(cfg: string, catalogPath: string | null): string {
  let out = cfg;
  for (const f of FEATURES) out = setTomlTableKey(out, 'features', f, false);
  if (catalogPath) out = setTopLevelTomlKey(out, 'model_catalog_json', catalogPath);
  return out;
}

/** The same switch as `-c` overrides, which also reach a resume run in another CODEX_HOME. */
export function codexNoSubagentArgs(catalogPath: string | null): string[] {
  const args = FEATURES.flatMap((f) => ['-c', `features.${f}=false`]);
  if (catalogPath) args.push('-c', `model_catalog_json=${JSON.stringify(catalogPath)}`);
  return args;
}
