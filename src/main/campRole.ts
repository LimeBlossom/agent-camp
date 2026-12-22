// Which camp tool set a camp MCP server process serves, decided from its own environment.
// agy reads one per-user mcp_config.json, so a worker's agy session starts the Boss-keyed entry
// with no CAMP_ROLE: its role has to come from the inherited AGENT_ID (card 651).

export type CampRole = 'worker' | 'dispatcher' | 'owner' | 'none';

export function campRoleFor(env: Record<string, string | undefined>): CampRole {
  if (env.CAMP_ROLE === 'worker') return 'worker';
  if (env.CAMP_ROLE === 'dispatcher') return 'dispatcher';
  const bossId = env.CAMP_BOSS_ID;
  const agentId = env.AGENT_ID ?? '';
  if (bossId === undefined || (agentId !== '' && agentId === bossId)) return 'owner';
  // A shared-config session that is not the Boss is a card worker; without an identity it has no tools.
  return agentId !== '' ? 'worker' : 'none';
}

/** Spawn-time check for an agy worker: the per-user mcp_config.json text must register the camp server.
 *  A miss refuses the spawn (card-tools-missing); the spawn is refused and logged (logSpawnRefusal). */
export function agyConfigHasCamp(text: string | null): boolean {
  if (!text) return false;
  try {
    const camp = (JSON.parse(text) as { mcpServers?: Record<string, { command?: unknown; args?: unknown }> }).mcpServers?.camp;
    return !!camp && typeof camp.command === 'string' && Array.isArray(camp.args) && camp.args.length > 0;
  } catch { return false; }
}
