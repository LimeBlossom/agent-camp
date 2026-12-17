// HiveManager: prompt and message templates read from the hive prompts folder.
// Each function is a HiveManager method moved verbatim (card 920); the class keeps a one-line delegate, so call it as this.name().
import type { HiveManager } from './hive';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AgentMeta } from './hiveTypes';

/** The Boss's own system prompt, for its headless wake; undefined for any other agent (card 1904). */
export function bossSystemPrompt(this: HiveManager, agentId: string): string | undefined {
  const root = this.root();
  const meta = this.registry().agents[agentId];
  if (!root || !meta?.isGod) return undefined;
  return this.injectedPrompt({ ...meta, id: agentId } as AgentMeta, this.agentDir(agentId), root, false, false);
}

/** Load prompt template from <hive>/prompts/ if present, or null to use bundled template. */
export function loadPromptTemplate(this: HiveManager, meta: AgentMeta): string | null {
  const root = this.root();
  if (!root) return null;
  try {
    return readFileSync(join(root, 'prompts', meta.isGod ? 'boss.md' : 'worker.md'), 'utf8');
  } catch { return null; }
}

/** Read a section afresh at spawn; null preserves its bundled text. */
export function loadPromptSection(this: HiveManager, key: string, values: Record<string, string> = {}): string | null {
  const root = this.root();
  if (!root || !/^[A-Za-z][A-Za-z0-9]*$/.test(key)) return null;
  try {
    const template = readFileSync(join(root, 'prompts', 'sections', `${key}.md`), 'utf8');
    return template.replace(/\{\{(name|id|dir|root|tools)\}\}/g, (match, name: string) => values[name] ?? match);
  } catch { return null; }
}
