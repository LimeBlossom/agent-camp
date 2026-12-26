import type { ContextRule } from '../shared/triggers';
import { bossAutoCompactWindow, compactAtLaunch } from './workerLaunch';

/** The headless wake request for an agent, with the Boss's own system prompt and MCP servers when it is the Boss (card 1904).
 *  A worker keeps the default system prompt; only the Boss's wake carries the Boss rules. */
export function sdkWakeRequestFor<R extends { agentId: string; boss?: boolean }>(
  req: R,
  deps: {
    systemPrompt: (agentId: string) => string | undefined;
    mcpServers: (agentId: string) => Record<string, unknown>;
    /** The live compact rule; its Boss budget sets the Claude auto-compact window. None adds no window. */
    compactRule?: () => ContextRule | undefined;
    /** The agent's own auto-compact point (compactAtFor: its override, else Pichu's limit); wins over the Boss budget. */
    compactAt?: (agentId: string) => number | undefined;
    /** The configured worker default. Unset adds no window to a headless worker. */
    workerCompactAt?: () => number | undefined;
  }
): R & { systemPrompt?: string; mcpServers?: Record<string, unknown>; autoCompactWindow?: number } {
  const windowOf = (at: number): number => Number(compactAtLaunch('claude', at).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  if (!req.boss) {
    const own = deps.compactAt?.(req.agentId) ?? deps.workerCompactAt?.();
    return own !== undefined ? { ...req, autoCompactWindow: windowOf(own) } : req;
  }
  const systemPrompt = deps.systemPrompt(req.agentId);
  const at = deps.compactAt?.(req.agentId);
  const window = at !== undefined ? windowOf(at) : bossAutoCompactWindow(deps.compactRule?.());
  return {
    ...req,
    mcpServers: deps.mcpServers(req.agentId),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(window !== undefined ? { autoCompactWindow: window } : {})
  };
}
