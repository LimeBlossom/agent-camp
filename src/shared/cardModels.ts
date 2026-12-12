/**
 * Which model did the work on a card. The harness records one run per worker session from what the
 * session actually ran on (never from the pick), and the card view and every ask_lime entry show it.
 * Pure; nothing here chooses a model.
 */
export interface CardModelRun {
  agent: string;
  provider: string;
  model: string;
  effort?: string;
  step?: number;
  /** A PTY session's id: its run row is opened when the session shows its model and closed when it ends. */
  session?: string;
  start: string;
  end: string;
  /** The runner named no model, so this is the model the wake was started with. */
  requestedOnly?: boolean;
  /** Model calls the session made on this card (its tool calls), set when the run closes (card 2480). */
  calls?: number;
}

export const MODEL_RUN_CAP = 40;

/** The effort a run carries when the runner reported none: the default a session starts on. */
export const DEFAULT_RUN_EFFORT = 'medium';

/** `models` plus `run`, newest last, capped. A run without an agent or model is dropped. */
export function recordModelRun(models: readonly CardModelRun[] | undefined, run: Partial<CardModelRun>): CardModelRun[] {
  const list = [...(models ?? [])];
  if (typeof run.agent !== 'string' || !run.agent || typeof run.model !== 'string' || !run.model.trim()) return list;
  list.push({
    agent: run.agent, provider: run.provider || 'claude', model: run.model.trim(),
    effort: run.effort || DEFAULT_RUN_EFFORT,
    ...(typeof run.step === 'number' ? { step: run.step } : {}),
    ...(run.session ? { session: run.session } : {}),
    start: run.start ?? '', end: run.end ?? '',
    ...(run.requestedOnly ? { requestedOnly: true } : {})
  });
  return list.slice(-MODEL_RUN_CAP);
}

/** Each model once, with its distinct efforts, in first-use order: "claude-sonnet-5-5 (medium), claude-opus-5-5 (high)". */
export function modelsLabel(models: readonly CardModelRun[] | undefined): string {
  const efforts = new Map<string, string[]>();
  for (const r of models ?? []) {
    const list = efforts.get(r.model) ?? [];
    const e = r.effort || DEFAULT_RUN_EFFORT;
    if (!list.includes(e)) list.push(e);
    efforts.set(r.model, list);
  }
  return [...efforts].map(([m, e]) => `${m} (${e.join(', ')})`).join(', ');
}

/** The line the harness adds to every ask_lime entry; empty when no model was recorded. */
export function workedByLine(models: readonly CardModelRun[] | undefined): string {
  const label = modelsLabel(models);
  const calls = cardCallCount(models);
  return label ? `Model(s) that did this work: ${label}${calls ? ` (${calls} model calls)` : ''}` : '';
}

/** A PTY session run: a repeat while the same session and model run is still open changes nothing; a returning model opens a new row. */
export function openSessionRun(models: readonly CardModelRun[] | undefined, run: Partial<CardModelRun> & { session: string }): CardModelRun[] {
  const list = models ?? [];
  if (list.some((r) => r.session === run.session && r.model === run.model?.trim() && r.end === r.start)) return [...list];
  return recordModelRun(list, run);
}

/** Closes the session's still-open runs: their end time is when the session ended. */
export function closeSessionRuns(models: readonly CardModelRun[] | undefined, session: string, end: string, calls?: number): CardModelRun[] {
  return (models ?? []).map((r) => (r.session === session && r.end === r.start ? { ...r, end, ...(typeof calls === 'number' && calls > 0 ? { calls } : {}) } : r));
}

/** Model calls over every run on the card: what a card cost in calls, the before/after number of card 2480. */
export function cardCallCount(models: readonly CardModelRun[] | undefined): number {
  return (models ?? []).reduce((n, r) => n + (typeof r.calls === 'number' ? r.calls : 0), 0);
}

/** Closes every still-open run of the agent (a new session, model or card replaced it): ends when the new one starts,
 *  and keeps the calls made since the run opened, so a session that moves between cards splits its calls by card. */
export function closeAgentOpenRuns(models: readonly CardModelRun[] | undefined, agent: string, end: string, calls?: number): CardModelRun[] {
  return (models ?? []).map((r) => (r.agent === agent && r.session && r.end === r.start ? { ...r, end, ...(typeof calls === 'number' && calls > 0 ? { calls } : {}) } : r));
}
