/**
 * Card 2493: a long job (a Unity run, a test suite, a build, a bake) reports to its card, not to a
 * live session. The result is one entry on card.jobResults; the card moves to todo and a fresh
 * session starts from it with the entry in its start prompt.
 */

export type JobKind = 'unity' | 'test' | 'build' | 'bake' | 'command' | 'splat';
export const JOB_KINDS: readonly JobKind[] = ['unity', 'test', 'build', 'bake', 'command', 'splat'];

export interface JobResult {
  /** The request id (the request file's name without .json). */
  id: string;
  kind: JobKind;
  ok: boolean;
  /** One line: what finished and why it failed, if it did. */
  summary: string;
  /** Where the run left files that are not in its checkout. Its own field, so the summary's cut cannot drop it. */
  handover?: string;
  /** The tail of the job's output on a failure, verbatim. */
  failures?: string;
  logPath: string | null;
  resultPath: string;
  durationSec: number;
  at: string;
}

/** How many job results a card keeps: the newest. */
export const JOB_RESULTS_KEPT = 10;
/** The most characters of a summary kept on the card. */
export const JOB_SUMMARY_CHARS = 300;
/** How many of a card's job results the start prompt shows: the newest. */
export const START_JOB_RESULTS_SHOWN = 3;

export function isJobKind(v: unknown): v is JobKind {
  return typeof v === 'string' && (JOB_KINDS as readonly string[]).includes(v);
}

export function isJobResult(v: unknown): v is JobResult {
  const r = v as Partial<JobResult> | null;
  return !!r && typeof r === 'object' && typeof r.id === 'string' && isJobKind(r.kind) && typeof r.ok === 'boolean'
    && typeof r.summary === 'string' && typeof r.resultPath === 'string';
}

/** The card's list with the entry appended (newest last, capped), or null when the same run is already there. */
export function appendJobResult(prior: unknown, entry: JobResult): JobResult[] | null {
  const list = Array.isArray(prior) ? prior.filter(isJobResult) : [];
  if (list.some((r) => r.id === entry.id && r.resultPath === entry.resultPath)) return null;
  const clean: JobResult = { ...entry, summary: entry.summary.replace(/\s+/g, ' ').trim().slice(0, JOB_SUMMARY_CHARS) };
  return [...list, clean].slice(-JOB_RESULTS_KEPT);
}

/** The start-prompt lines for a card's newest job results. */
export function jobResultLines(results: unknown): string[] {
  const list = Array.isArray(results) ? results.filter(isJobResult).slice(-START_JOB_RESULTS_SHOWN) : [];
  return list.flatMap((r) => {
    const head = `- ${r.kind} ${r.id} ${r.ok ? 'passed' : 'FAILED'}: ${r.summary} (result ${r.resultPath}${r.logPath ? `, log ${r.logPath}` : ''})${r.handover ? ` ${r.handover}` : ''}`;
    return r.failures ? [head, '```', r.failures, '```'] : [head];
  });
}
