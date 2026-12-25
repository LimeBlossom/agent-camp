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

/** Spawn-time check for an agy worker: the per-user mcp_config.json text must register the running build's camp
 *  server, and its command and script must exist. Returns why it does not, or null.
 *  A reason refuses the spawn (card-tools-missing); the spawn is refused and logged (logSpawnRefusal). */
export function agyCampProblem(text: string | null, running: { command: string; args: string[] }, exists: (path: string) => boolean): string | null {
  if (!text) return 'the file is missing or empty';
  let camp: { command?: unknown; args?: unknown } | undefined;
  try {
    camp = (JSON.parse(text) as { mcpServers?: Record<string, { command?: unknown; args?: unknown }> } | null)?.mcpServers?.camp;
  } catch { return 'the file is not valid JSON, so Camp did not update it'; }
  if (!camp) return 'the camp server is not registered';
  const script: unknown = Array.isArray(camp.args) ? camp.args[0] : undefined;
  for (const [what, path, want] of [['command', camp.command, running.command], ['script', script, running.args[0]]] as const) {
    if (typeof path !== 'string' || !path) return `the camp server has no ${what}`;
    if (!exists(path)) return `the camp server's ${what} ${path} does not exist`;
    if (path !== want) return `the camp server's ${what} is ${path}, not the running Camp's ${want}`;
  }
  return null;
}
