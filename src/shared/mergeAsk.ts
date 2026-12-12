/**
 * The Merge button on ASK ME. A card's approved-merge action (approveAction, set by ask_lime
 * on_approve) belongs to one question; the button sends the same answer as typing the approve
 * word, through the ordinary answer path (shared/answerAsk.ts), so the harness merges it exactly
 * as it would a typed "good". Nothing here merges anything.
 */

/** The reply that merges: the word the approve line asks Lime to type. */
export const MERGE_ANSWER = 'good';

/**
 * True when `open` is the ask this card's approved-merge action belongs to. The action binds to one
 * ask by its text and its askedAt, so a re-asked question with the same text shows no stale Merge.
 */
export function hasMergeAction(card: object, open: { q?: string; askedAt?: string } | undefined): boolean {
  const action = (card as { approveAction?: unknown }).approveAction;
  if (typeof open?.q !== 'string' || !action || typeof action !== 'object') return false;
  const bound = action as { q?: unknown; askedAt?: unknown };
  return bound.q === open.q && typeof bound.askedAt === 'string' && bound.askedAt === open.askedAt;
}

/** The draft to keep once `sent` went out: a typed draft survives a Merge press; only the sent text is cleared. */
export function draftAfterSend(draft: string, sent: string): string {
  return draft === sent ? '' : draft;
}

/**
 * Settles the draft once a send lands. `readDraft` is called here, after the send has finished, so
 * it sees what was typed while the send was in flight, not the draft as it stood when the send began.
 */
export function settleDraft(readDraft: () => string, writeDraft: (draft: string) => void, sent: string): void {
  writeDraft(draftAfterSend(readDraft(), sent));
}

/**
 * Runs one send, then settles the draft. Settles only when the send saved something (a null result
 * keeps the draft for a retry). The draft is read after the send resolves, so it sees what was typed
 * while the send was in flight.
 */
export async function sendAndSettle<T>(
  send: () => Promise<T | null>,
  draft: { read: () => string; write: (d: string) => void },
  sent: string
): Promise<T | null> {
  const result = await send();
  if (result) settleDraft(draft.read, draft.write, sent);
  return result;
}
