import { isFence } from './mergeFence';
import { isCardNeeds } from '../shared/cardNeeds';

/** The task-create body create_card and dispatch queue: only the fields the caller set. */
export function createBody(c: { id?: string; title: string; description?: string; project?: string; priority?: string; assignee?: string; difficulty?: string; kind?: string; kindReason?: string; fence?: unknown; needs?: unknown; steps?: unknown; tests?: unknown; lane?: unknown; harm?: unknown; harmEvidence?: unknown; dependsOn?: string[]; effort?: unknown; effortReason?: unknown; blocksMergesOf?: unknown }): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const k of ['id', 'title', 'description', 'project', 'priority', 'assignee', 'difficulty', 'kind', 'kindReason'] as const) {
    const v = c[k];
    if (typeof v === 'string' && v.trim()) body[k] = v.trim();
  }
  if (Array.isArray(c.dependsOn)) body.dependsOn = c.dependsOn;
  if (isFence(c.fence)) body.fence = c.fence.map((g) => g.trim());
  if (isCardNeeds(c.needs)) body.needs = c.needs;
  if (Array.isArray(c.steps)) body.steps = c.steps;
  if (typeof c.tests === 'boolean') body.tests = c.tests;
  if (c.lane === 'small') body.lane = c.lane;
  if (c.effort !== undefined && c.effort !== null) body.effort = c.effort;
  if (typeof c.effortReason === 'string') body.effortReason = c.effortReason;
  for (const k of ['harm', 'harmEvidence'] as const) if (c[k] !== undefined) body[k] = c[k];
  if (typeof c.blocksMergesOf === 'string' && c.blocksMergesOf.trim()) body.blocksMergesOf = c.blocksMergesOf.trim();
  return body;
}
