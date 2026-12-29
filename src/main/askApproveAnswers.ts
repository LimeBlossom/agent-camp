import { YES_NO } from './campToolSchemas';

/** Why a decision's answers do not make it answerable, or null when they do. */
export function badAnswers(answers: unknown, questionMd: string): string | null {
  if (answers === YES_NO) return null;
  if (!Array.isArray(answers) || answers.length < 2 || !answers.every((a) => typeof a === 'string' && a.trim())) {
    return `a decision needs answers: "${YES_NO}", or two or more option labels from the question (e.g. ["A","B"]). With nothing to choose it is a result.`;
  }
  const missing = (answers as string[]).filter((a) => !questionMd.includes(a.trim()));
  return missing.length ? `answers ${missing.join(', ')} do not appear in question_md; name each option in the question.` : null;
}

/** limeApproval is the harness's to write when Lime approves; no tool input may carry it. */
export function limeApprovalError(tokens: unknown): string | undefined {
  return tokens && typeof tokens === 'object' && 'limeApproval' in tokens ? 'tokens.limeApproval is recorded by the harness when Lime approves the ask; leave it out.' : undefined;
}

/** approve_answers marks which answers approve a merge, a token cost or the picture shown (`visual`); `badAnswersErr` is the caller's answers check. */
export function approveAnswersError(o: { kind?: unknown; onApprove?: unknown; tokens?: unknown; answers?: unknown; approveAnswers?: unknown }, visual: boolean, badAnswersErr: string | null): string | null {
  if (o.approveAnswers === undefined) return null;
  const offered = Array.isArray(o.answers) ? o.answers as unknown[] : [];
  if (o.kind !== 'decision' || (o.onApprove === undefined && o.tokens === undefined && !visual)) return 'approve_answers marks which options approve a merge, a token cost or an image: send it on a decision with on_approve, tokens or an image.';
  const l = o.approveAnswers;
  if (!Array.isArray(l) || !offered.length || !l.every((x) => typeof x === 'string' && offered.includes(x))) return 'approve_answers must be option labels listed in answers (not yes_no).';
  if (!l.length && o.onApprove !== undefined) return 'on_approve needs at least one approving label in approve_answers; drop on_approve when no option approves the merge.';
  return badAnswersErr;
}

/** Why a visual ask with option labels on a card with a merge is refused: Lime's pick would have no known meaning for the merge or Snivy's PASS. */
export function missingApproveAnswersError(answers: unknown, approveAnswers: unknown, onApprove: unknown): string | null {
  if (!Array.isArray(answers) || approveAnswers !== undefined) return null;
  return `approve_answers is missing: this ask shows media and offers options on a card with a merge, so say which labels approve the work as shown. Send ask_lime again with approve_answers, ${onApprove === undefined ? `a list from ${JSON.stringify(answers)}, or [] when none of them approves` : `one or more of ${JSON.stringify(answers)}`}.`;
}
