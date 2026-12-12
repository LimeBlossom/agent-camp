/** Turn the existing cumulative live usage sample into first-observed inference evidence. */
export interface ClaudeInferenceSample {
  agentId: string;
  sessionId: string | null;
  ts: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  model: string | null;
}

export function confirmedClaudeInference(sample: ClaudeInferenceSample): Record<string, unknown> | null {
  if (!sample.sessionId || !sample.model?.startsWith('claude-')) return null;
  const tokens = sample.input + sample.output + sample.cacheRead + sample.cacheCreation;
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  return {
    ts: sample.ts, kind: 'inference-confirmed', agentId: sample.agentId,
    sessionId: sample.sessionId, model: sample.model, evidence: 'live-usage-sample', funding: 'unknown'
  };
}
