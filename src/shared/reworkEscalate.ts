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
