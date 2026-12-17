/** limeApproval is the harness's to write when Lime approves; no tool input may carry it. */
export function limeApprovalError(tokens: unknown): string | undefined {
  return tokens && typeof tokens === 'object' && 'limeApproval' in tokens ? 'tokens.limeApproval is recorded by the harness when Lime approves the ask; leave it out.' : undefined;
}

/** approve_answers marks which answers approve a merge or token cost; `badAnswersErr` is the caller's answers check. */
export function approveAnswersError(o: { kind?: unknown; onApprove?: unknown; tokens?: unknown; answers?: unknown; approveAnswers?: unknown }, badAnswersErr: string | null): string | null {
  if (o.approveAnswers === undefined) return null;
  const offered = Array.isArray(o.answers) ? o.answers as unknown[] : [];
  if (o.kind !== 'decision' || (o.onApprove === undefined && o.tokens === undefined)) return 'approve_answers marks which options approve a merge or token cost: send it on a decision with on_approve or tokens.';
  const l = o.approveAnswers;
  if (!Array.isArray(l) || !l.length || !l.every((x) => typeof x === 'string' && offered.includes(x))) return 'approve_answers must be option labels listed in answers (not yes_no).';
  return badAnswersErr;
}
