// HiveManager: the parts of a Codex agent's config.toml (model catalog, MCP server tables, hook trust) and the helper server entry.
// Each function is a HiveManager method (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { CODEX_SUBAGENT_CATALOG, catalogFetchedAt, stripSubagentCatalog } from '../shared/codexSubagents';
import { codexClaudeHookCommands } from './claudeHookAdapter';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { listCodexHooks } from './hiveDocs';
import { trustOwnHooks } from '../shared/codexSandbox';
import type { HiveManager } from './hive';

/** Writes the freshest models cache (the user's or the agent's own) with no multi-agent
 *  model into the agent's CODEX_HOME; returns its path, or null with no cache to copy. */
export function writeSubagentCatalog(this: HiveManager, home: string, userHome: string): string | null {
  const caches = [join(userHome, 'models_cache.json'), join(home, 'models_cache.json')]
    .map((p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } })
    .filter((t): t is string => t !== null)
    .sort((a, b) => catalogFetchedAt(b) - catalogFetchedAt(a));
  for (const text of caches) {
    const stripped = stripSubagentCatalog(text);
    if (!stripped) continue;
    const p = join(home, CODEX_SUBAGENT_CATALOG);
    writeFileSync(p, stripped, 'utf8');
    return p;
  }
  return null;
}



/** The camp_helper stdio server entry a Claude worker's mcp.json carries. */
export function helperMcpEntry(this: HiveManager, agentId: string): { command: string; args: string[]; env: Record<string, string> } {
  const root = this.root();
  const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: '1', AGENT_ID: agentId, ...(root ? { AGENT_DIR: join(root, 'agents', agentId) } : {}) };
  const sock = this.sockPath();
  if (sock) env.CAMP_HOOK_SOCK = sock;
  return { command: process.execPath, args: [join(__dirname, 'claudeHelperMcpServer.js')], env };
}



/** The `[mcp_servers.camp_helper]` table: the Codex agent's Camp helper,
 *  in place of Codex's own subagents. A helper run lasts minutes, past Codex's 60 s default. */
export function withClaudeHelperServer(this: HiveManager, config: string, agentId: string, cwd: string): string {
  const kept = config.split('\n');
  const out: string[] = [];
  let dropping = false;
  for (const line of kept) {
    const h = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (h) dropping = /^mcp_servers\.("camp_helper"|camp_helper)(\.|$)/.test(h[1]);
    if (!dropping) out.push(line);
  }
  const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: '1', AGENT_ID: agentId };
  const sock = this.sockPath();
  if (sock) env.CAMP_HOOK_SOCK = sock;
  env.CODEX_HOME = join(this.agentDir(agentId), '.codex');
  // request_job files under the agent folder (card 2493), as the Claude worker's helper entry already gets it.
  env.AGENT_DIR = this.agentDir(agentId);
  const script = join(__dirname, 'claudeHelperMcpServer.js');
  const body = out.join('\n');
  return `${body}${body.endsWith('\n') || body === '' ? '' : '\n'}\n[mcp_servers.camp_helper]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([script])}\ncwd = ${JSON.stringify(cwd)}\nstartup_timeout_sec = 20\ntool_timeout_sec = 1800\n\n[mcp_servers.camp_helper.env]\n${Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join('\n')}\n`;
}



/** The `[mcp_servers.camp]` table: a Codex worker's finish_card, patch_my_card and inform (card 2480), the same server a Claude worker's mcp.json carries. */
export function withCampWorkerServer(this: HiveManager, config: string, agentId: string, cwd: string): string {
  const out: string[] = [];
  let dropping = false;
  for (const line of config.split('\n')) {
    const h = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (h) dropping = /^mcp_servers\.("camp"|camp)(\.|$)/.test(h[1]);
    if (!dropping) out.push(line);
  }
  const entry = this.campMcpEntry(this.root() ?? '', {});
  const env: Record<string, string> = { ...entry.env, AGENT_ID: agentId, CAMP_ROLE: 'worker' };
  const body = out.join('\n');
  return `${body}${body.endsWith('\n') || body === '' ? '' : '\n'}\n[mcp_servers.camp]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify(entry.args)}\ncwd = ${JSON.stringify(cwd)}\nstartup_timeout_sec = 20\ntool_timeout_sec = 120\n\n[mcp_servers.camp.env]\n${Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join('\n')}\n`;
}



/** Marks the hooks this hive wrote into a worker's config.toml as trusted, so Codex never
 *  stops a worker at its hook-review prompt for them. Codex fingerprints a hook from its
 *  definition and reports the fingerprint in `hooks/list`, so we ask it rather than
 *  computing one. Only commands under the hive's bin folder count as ours. Best-effort: a
 *  failed listing leaves the worker to Codex's normal prompt. */
export async function trustOwnCodexHooks(this: HiveManager, home: string): Promise<void> {
  const root = this.root();
  if (!root || process.platform === 'win32') return;
  const bin = join(root, 'bin');
  try {
    const hooks = await listCodexHooks(home);
    if (!hooks.length) return;
    const configPath = join(home, 'config.toml');
    const cfg = readFileSync(configPath, 'utf8');
    const next = trustOwnHooks(cfg, hooks, (command) => command.includes(bin));
    if (next !== cfg) writeFileSync(configPath, next, 'utf8');
  } catch (e) { console.error('[hive] trusting codex hooks failed:', e); }
}



/** Every Codex agent's config.toml in the hive, as hook-trust sources for mergeHookTrust. */
export function codexHookTrustSources(this: HiveManager, agentsDir: string): Array<{ text: string; mtimeMs: number }> {
  const out: Array<{ text: string; mtimeMs: number }> = [];
  let names: string[] = [];
  try { names = readdirSync(agentsDir); } catch { return out; }
  for (const n of names) {
    const p = join(agentsDir, n, '.codex', 'config.toml');
    try { out.push({ text: readFileSync(p, 'utf8'), mtimeMs: statSync(p).mtimeMs }); } catch { /* not a codex agent */ }
  }
  return out;
}



/** Codex hook entries for the user's Claude hooks, from ~/.claude/settings.json. */
export function claudeHooksForCodex(this: HiveManager): Array<{ event: string; command: string }> {
  const root = this.root();
  const adapter = root ? join(root, 'bin', 'claude-hook-adapter.cjs') : null;
  if (!adapter || !existsSync(adapter)) return [];
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'), 'utf8'));
  } catch { return []; }
  return codexClaudeHookCommands(settings, this.nodeRun(adapter));
}
