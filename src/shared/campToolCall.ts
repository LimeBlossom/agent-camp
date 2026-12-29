/**
 * How a session spells a camp MCP tool when it calls one. A bare `finish_card` is not callable in any engine, so every
 * prompt, nudge and refusal that names a worker tool gets the name from campToolCall (test/camp-tool-call.test.cjs).
 * No imports: the renderer and the camp MCP server both load it.
 */

export const CAMP_WORKER_TOOL_NAMES = [
  'finish_card', 'patch_my_card', 'inform', 'report_friction', 'swap_screenshots',
  'review_verdict', 'vault_pass', 'visual_verdict'
] as const;
export type CampToolName = (typeof CAMP_WORKER_TOOL_NAMES)[number];

export const CAMP_TOOL_ENGINES = ['claude-repl', 'claude-tool-use', 'codex', 'local', 'agy'] as const;
export type CampToolEngine = (typeof CAMP_TOOL_ENGINES)[number];

/** The name this engine calls the tool by. agy joins server and tool with single underscores; the others use MCP's double ones. */
export function campToolCall(name: CampToolName, engine: CampToolEngine): string {
  return `${engine === 'agy' ? 'mcp_camp_' : 'mcp__camp__'}${name}`;
}

/** The engine of a registry provider. Every Claude session maps to one engine, REPL or not: the worker pack must stay
 *  byte-identical for all workers of a provider, and both spell the tools the same. */
export function campToolEngine(provider: string | undefined): CampToolEngine {
  if (provider === 'antigravity') return 'agy';
  return provider === 'codex' ? 'codex' : 'claude-repl';
}
