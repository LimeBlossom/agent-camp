/**
 * Card 5561: a design review that credit refuses runs on a subscription engine instead (Claude CLI on the plan,
 * else Codex), reading the same prompt and printing the merge-review.mjs format so parseReview reads it unchanged.
 */
import { DEFAULT_EFFORT, type EffortLevel } from '../shared/effort';

export const NO_REVIEW_ENGINE = 'no review engine available';
export type SubscriptionEngineId = 'claude' | 'codex';
export interface SubscriptionEngine { id: SubscriptionEngineId; bin: string }
export interface SubscriptionExec { (bin: string, args: string[], opts: { cwd: string; timeoutSec: number; input?: string }): Promise<{ code: number | null; stdout: string }> }
export interface SubscriptionReviewDeps { find: (name: string) => string | null; exec: SubscriptionExec; timeoutSec: number; effort?: EffortLevel }

const ORDER: SubscriptionEngineId[] = ['claude', 'codex'];

export function pickSubscriptionEngine(find: (name: string) => string | null): SubscriptionEngine | null {
  for (const id of ORDER) { const bin = find(id); if (bin) return { id, bin }; }
  return null;
}

const SYSTEM = 'You are a careful design reviewer. You can only read files in the working directory. Report real defects only. ' +
  'End your answer with ONE fenced json block, exactly this shape: {"findings":[{"severity":"blocking","text":"what is wrong","scope":"fix","scenario":"the state or order of events, and the wrong outcome"}]}. ' +
  'severity is "blocking" or "non-blocking"; scope is "fix", "new" or "outside" as the task says; a blocking finding with no scenario is dropped as a nit. With nothing to report, emit {"findings":[]}.';

/** The last fenced json block of a reply, as a findings object; undefined when it has none or it does not parse. */
export function findingsOf(text: string): { findings: unknown[] } | undefined {
  const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)\n\s*```/g)];
  const last = blocks[blocks.length - 1];
  if (!last) return undefined;
  try { const p = JSON.parse(last[1]) as { findings?: unknown }; return Array.isArray(p?.findings) ? { findings: p.findings } : undefined; } catch { return undefined; }
}

/** Runs the review on the first available subscription engine; null when none is installed. */
export async function runSubscriptionReview(tree: string, prompt: string, d: SubscriptionReviewDeps): Promise<{ ok: boolean; stdout: string; engine?: SubscriptionEngineId } | null> {
  const engine = pickSubscriptionEngine(d.find);
  if (!engine) return null;
  const full = SYSTEM + '\n\n' + prompt;
  const args = engine.id === 'claude'
    ? ['-p', '--allowedTools', 'Read,Grep,Glob', '--disallowedTools', 'Bash,Write,Edit,NotebookEdit,WebFetch,WebSearch,Task', '--permission-mode', 'dontAsk', '--model', 'claude-sonnet-5-6', '--settings', JSON.stringify({ effortLevel: d.effort ?? DEFAULT_EFFORT }), ...(d.effort === 'max' ? ['--effort', 'max'] : [])]
    : ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-c', `model_reasoning_effort=${JSON.stringify(d.effort ?? DEFAULT_EFFORT)}`, '-'];
  let r: { code: number | null; stdout: string };
  try { r = await d.exec(engine.bin, args, { cwd: tree, timeoutSec: d.timeoutSec, input: full }); }
  catch (e) { return { ok: false, stdout: `${engine.id} failed to run: ${(e as Error)?.message ?? e}`, engine: engine.id }; }
  const text = r.stdout.trim();
  if (r.code !== 0 || !text) return { ok: false, stdout: `${engine.id} exited ${r.code}: ${text.slice(0, 200)}`, engine: engine.id };
  const found = findingsOf(text);
  const lines = [...(found ? ['REVIEW_FINDINGS ' + JSON.stringify(found)] : []), 'REVIEW_BEGIN', text, 'REVIEW_END', 'CREDITS_USAGE ' + JSON.stringify({ route: 'subscription-review', engine: engine.id, cost_usd: 0 })];
  return { ok: true, stdout: lines.join('\n'), engine: engine.id };
}
