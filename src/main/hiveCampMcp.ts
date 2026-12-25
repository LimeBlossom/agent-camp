// HiveManager: camp MCP server launch entry, Boss MCP config and the startup health check.
// Each function is a HiveManager method moved verbatim (card 920); the class keeps a one-line delegate, so call it as this.name().
import type { HiveManager } from './hive';
import { statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { writeIfChangedIn, type AgentMeta } from './hiveTypes';

/** Resolve the camp MCP server script path. Falls back to bundled when missing or unset. */
export function campMcpServerScript(this: HiveManager, customPath?: string): string {
  const candidate = customPath ?? process.env.CAMP_MCP_SERVER_PATH ?? this._campMcpServerPath;
  try {
    if (candidate && isAbsolute(candidate) && statSync(candidate).isFile()) return candidate;
  } catch { /* missing override uses the bundled server */ }
  return join(__dirname, 'campMcpServer.js');
}

/** The camp server's launch entry, without the session identity. */
export function campMcpEntry(this: HiveManager, root: string, opts: { campMcpServerPath?: string; campConfigPath?: string }): { command: string; args: string[]; env: Record<string, string> } {
  return {
    command: process.execPath,
    args: [this.campMcpServerScript(opts.campMcpServerPath)],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      HIVE_ROOT: root,
      CAMP_MERGE_CLEANUP: this.approvedMergeDeps.cleanup?.() ? '1' : '0',
      ...(opts.campConfigPath ? { CAMP_CONFIG_PATH: opts.campConfigPath } : {})
    }
  };
}

/** The camp MCP servers a headless Boss wake runs with: the entry the PTY Boss gets, serving only that Boss. */
export function bossMcpServers(this: HiveManager, bossId: string, opts: { campMcpServerPath?: string; campConfigPath?: string }): Record<string, unknown> {
  const camp = this.campMcpEntry(this.root() ?? '', opts);
  return { camp: { ...camp, env: { ...camp.env, CAMP_BOSS_ID: bossId } } };
}

/** The one file agy reads its MCP servers from. */
export function agyMcpConfigPath(home: string): string {
  return join(home, '.gemini', 'config', 'mcp_config.json');
}

/** agy has no per-session MCP flag and reads servers only from the per-user
 *  mcp_config.json, so the camp server goes there. Every agy session then starts it;
 *  the inherited AGENT_ID against CAMP_BOSS_ID picks its tools (campRole.ts).
 *  Runs before every agy spawn, resumes included, whichever engine the Boss is on: a packaged
 *  Camp's execPath moves per launch. A quitting Camp kills its agy sessions, so none keeps an old path. */
export function installAgyCampMcp(this: HiveManager, agentId: string, root: string, opts: { campMcpServerPath?: string; campConfigPath?: string }): void {
  const home = this.userConfigHome;
  if (!home) return;
  const p = agyMcpConfigPath(home);
  try {
    let existing: { mcpServers?: Record<string, unknown> } & Record<string, unknown> = {};
    if (this.store.exists(p)) {
      try { existing = JSON.parse(this.store.readText(p)); } catch {
        // agy tolerates comments here; never overwrite a file we cannot parse.
        this.appendLog({ kind: 'camp-mcp-install-skipped', agentId, reason: 'unparseable mcp_config.json', path: p });
        return;
      }
    }
    const camp = this.campMcpEntry(root, opts);
    // Always set, empty without a Boss: campRoleFor gives a session with no CAMP_BOSS_ID the Boss's tools.
    existing.mcpServers = { ...(existing.mcpServers ?? {}), camp: { ...camp, env: { ...camp.env, CAMP_BOSS_ID: this.registry().godId ?? '' } } };
    this.store.mkdirp(dirname(p));
    writeIfChangedIn(this.store, p, JSON.stringify(existing, null, 2));
  } catch (e) {
    this.appendLog({ kind: 'camp-mcp-install-failed', agentId, error: String(e) });
  }
}

export function cancelCampMcpChecks(this: HiveManager): void {
  for (const t of this.campMcpTimers.values()) clearTimeout(t);
  this.campMcpTimers.clear();
}

/** Whether the Boss's camp server checked in (camp-mcp.json) since its latest spawn. */
export function campMcpHealth(this: HiveManager, agentId: string): { ok: boolean; reason: string } {
  const root = this.root();
  const since = this.campMcpSpawnedAt.get(agentId);
  if (!root || since === undefined) return { ok: false, reason: 'no spawn recorded' };
  let rec: { at?: string } | null = null;
  try { rec = JSON.parse(this.store.readText(join(root, 'agents', agentId, 'camp-mcp.json'))); } catch { /* none */ }
  if (!rec) return { ok: false, reason: 'the camp MCP server never checked in' };
  const at = Date.parse(rec.at ?? '');
  if (!(at >= since)) return { ok: false, reason: 'the last camp MCP check-in is from before this spawn (stale)' };
  return { ok: true, reason: 'checked in' };
}

export function scheduleCampMcpCheck(this: HiveManager, meta: AgentMeta): void {
  this.campMcpSpawnedAt.set(meta.id, Date.now());
  const prev = this.campMcpTimers.get(meta.id);
  if (prev) clearTimeout(prev);
  const waitedMs = this._campMcpCheckDelayMs;
  const timer = setTimeout(() => {
    this.campMcpTimers.delete(meta.id);
    const health = this.campMcpHealth(meta.id);
    if (health.ok) return;
    const message = `${meta.name} has no camp tools: ${health.reason} within ${Math.round(waitedMs / 1000)}s of its spawn (provider ${meta.provider ?? 'claude'}). Respawn it to retry.`;
    this.appendLog({ kind: 'camp-mcp-missing', agentId: meta.id, provider: meta.provider ?? 'claude', reason: health.reason, waitedMs });
    this.emit?.('hive:degraded', { agentId: meta.id, name: meta.name, reason: 'camp-mcp', message });
    // No renderer listens for hive:degraded, and a Boss without camp still reads its inbox.
    try { this.send({ to: meta.id, act: 'inform', subject: 'camp MCP server missing: your camp tools are not attached', body: message, action_required: true }, 'harness'); } catch { /* the log line stands */ }
  }, waitedMs);
  timer.unref?.();
  this.campMcpTimers.set(meta.id, timer);
}
