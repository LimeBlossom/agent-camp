/** The required `escalate` of a rework message (Lime 2026-11-29): false for a fix list,
 *  {reason} when the model could not handle the problem. Only the latter escalates a card. */
export type ReworkEscalate = false | { reason: string };

/** Why a message's rework/escalate pair is refused, or null when it is valid. */
export function reworkEscalateError(rework: unknown, escalate: unknown): string | null {
  const hasRework = typeof rework === 'string' && rework.trim() !== '';
  if (!hasRework) return escalate === undefined ? null : 'escalate is only for a rework message; add "rework":"<card-id>" or drop escalate';
  if (escalate === false) return null;
  const reason = escalate && typeof escalate === 'object' && !Array.isArray(escalate) ? (escalate as { reason?: unknown }).reason : undefined;
  if (typeof reason === 'string' && reason.trim()) return null;
  return 'a rework needs "escalate": false (small errors, a fix list) or {"reason":"..."} (wrong approach, the same failure repeated, a problem beyond the model)';
}

/** Why a message's rework/noCodeChange pair is refused, or null when it is valid. Absent means a code change is needed. */
export function reworkNoCodeChangeError(rework: unknown, noCodeChange: unknown): string | null {
  if (noCodeChange === undefined) return null;
  if (typeof rework !== 'string' || !rework.trim()) return 'noCodeChange is only for a rework message; add "rework":"<card-id>" or drop noCodeChange';
  return typeof noCodeChange === 'boolean' ? null : 'noCodeChange must be true (the next done may stay at the same head) or false';
}

/** Put on the card of a send-back that asks for no code change. */
export const NO_CODE_CHANGE_NOTE = 'No code change is needed: settle what this asks, then send a new done at the same head. That done goes to review.';

/** Ends the refusal of a done at a sent-back head, for a send-back that forgot to say no code change is needed. */
export const NO_CODE_CHANGE_ASK = 'If the send-back asked for no code change, do not add an empty commit or rebase: ask the Boss to send the card back with rework noCodeChange true, then send the done again at this head.';
