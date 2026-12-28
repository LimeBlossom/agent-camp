/** The note the harness appends when a worker's done parks its card: merge review runs, then the
 *  harness merges. Waiting state lives in the card's typed `review` field; this text is for people. */
export const MERGE_WAIT_NOTE = 'done reported: merge review, then harness merge (auto: done message)';

/** The note prefix when the harness hands a done to the Boss for a hand merge (held, or the merge failed). */
export const HAND_MERGE_NOTE = 'held for a Boss hand merge';

/** The note prefix when an unmerged done went to the reviewer: the Boss has nothing to do for it. */
export const REVIEWER_HOLD_NOTE = 'not merged, with the reviewer';

/** The note prefix when an unmerged done was already sent back: its worker acts next. */
export const SENT_BACK_HOLD_NOTE = 'not merged, sent back to its worker';

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A waiting line markCardMerged rewrites to "merged <sha> into <target>": the current note, or the
 *  phrase older cards still carry. Anchored, so 'awaiting review, will merge later' is untouched (card 1847). */
export const MERGE_WAIT_LINE = new RegExp(`${escapeRe(MERGE_WAIT_NOTE)}|(?:${[HAND_MERGE_NOTE, REVIEWER_HOLD_NOTE, SENT_BACK_HOLD_NOTE].map(escapeRe).join('|')})\\b|\\bawaiting (?:boss )?merge\\b(?:\\s*\\(auto: done message\\))?`, 'i');

/** The send-back-cap hold's wording ("held after N send-backs"): a card carrying it waits for the Boss, merged or not. */
export const HELD_AFTER_SEND_BACKS = /held after \d+ send-backs?/i;

/** Card 798: the send-back cap hold ("held after N send-backs"): the head carries findings no worker has fixed, so no harness route lands it. Other holds (no base, stale branch) clear on a fresh accept. */
export function heldAfterSendBacks(card: { bossTriage?: { reason?: unknown } | null }): boolean {
  const r = card.bossTriage?.reason;
  return typeof r === 'string' && HELD_AFTER_SEND_BACKS.test(r);
}

export const AWAITING_MERGE = /awaiting\b.*?\bmerge/i;
const NOT_AWAITING = /\b(?:not|no longer)\s+awaiting\b/i;

/** Legacy read for the one-time blocked-card migration only: true when the card's latest note
 *  (last array entry, or last non-empty line of a string) says it waits on a merge. Live state
 *  reads the typed `review` field instead (card 2397). */
export function latestNoteAwaitingMerge(notes: unknown): boolean {
  const entries = Array.isArray(notes)
    ? notes.filter((n): n is string => typeof n === 'string')
    : typeof notes === 'string' ? notes.split('\n') : [];
  const last = entries.map((l) => l.trim()).filter(Boolean).pop() ?? '';
  return AWAITING_MERGE.test(last) && !NOT_AWAITING.test(last);
}

/** True when the card's open review records that the harness already merged its branch (the close is still to come). */
export function reviewMerged(card: unknown): boolean {
  const m = inReview(card) ? (card as { review: { merged?: unknown } }).review.merged : undefined;
  return !!m && typeof m === 'object';
}

/** True when a card carries a typed merge review (set by the harness on a worker's done). */
export function inReview(card: unknown): boolean {
  const r = (card as { review?: unknown } | null)?.review;
  return !!r && typeof r === 'object' && !Array.isArray(r);
}
