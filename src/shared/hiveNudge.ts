/**
 * The inbox-wake nudge — the text queued for an agent that has unread hive mail,
 * and the predicate the message queue uses to keep only one of them pending.
 *
 * The nudge is QUEUED the moment fresh mail is seen but TYPED only once the agent
 * is idle and off cooldown, and it survives a renderer reload in the persisted
 * queue. By the time it lands, the agent has often already drained that mail and
 * filed it under `inbox/.done/` — so the nudge arrives against an inbox the agent
 * itself just emptied.
 */

/** A progress-only inform (the Unity broker's "request X is queued"): it lands in the inbox
 *  for the record but wakes nobody; the terminal result that follows it does. */
export function isProgressOnly(m: { act?: string; progress?: boolean }): boolean {
  return m.progress === true && m.act === 'inform';
}

/** The inbox ids a live worker is woken for: everything but progress-only mail. */
export function liveWakeIds(inbox: readonly { id?: string; act?: string; progress?: boolean }[]): string[] {
  return inbox.filter((m) => !isProgressOnly(m)).map((m) => m.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/** The fixed head of every nudge; the ids that follow differ per nudge. */
const NUDGE_HEAD = 'You have new hive inbox message(s)';

/** Closing time: the mail that matters is the shutdown brief, and anything else
 *  read now would start work the floor is about to close on. */
const CLOSING_MARK = 'WRAP UP is in progress.';
const WORKER_CLOSING = `${CLOSING_MARK} Read your inbox for the wrap-up brief and handle ONLY that: park or commit your work-in-progress, append your state and next steps to your memory.md, then reply to the Boss ("to":"boss") with the subject exactly "WRAP-UP-ACK". Do not start, resume or accept any other work or card; leave every other message in your inbox for after wrap-up.`;
const BOSS_CLOSING = `${CLOSING_MARK} Read your inbox and handle ONLY the shutdown protocol: collect each worker's WRAP-UP-ACK, save your own state, then send WRAP-UP-COMPLETE. Do not create or assign cards and do not start new work.`;

/** How a wake reaches one agent: as usual, with the closing-time text, or not at all
 *  (a worker that has already sent its CLOSING-TIME-ACK). */
export type WakeMode = 'normal' | 'closing' | 'skip';

/**
 * Build the nudge, naming the messages that prompted it.
 *
 * The ids are diagnostic, NOT a work list: they let an agent tell "I already
 * handled this last turn" (the id sits in `inbox/.done/`) from "the harness woke
 * me for nothing", which is the distinction it otherwise cannot make and burns a
 * round-trip guessing at. The pending inbox stays authoritative — an agent that
 * has a nudge suppressed by the one-pending rule below still finds its mail by
 * reading the directory, so the text must never invite it to stop at the ids.
 */
/** Card 2396: at most this many digest lines ride one Boss nudge; the newest are kept and the rest counted. */
export const BOSS_DIGEST_NUDGE_LINES = 20;

/** Card 2396: the digest lines one Boss nudge types, the newest up to the cap. Only these are marked
 *  delivered, so older lines stay pending for the next nudge. */
export function bossDigestNudgeLines(lines: readonly string[]): string[] {
  return lines.slice(-BOSS_DIGEST_NUDGE_LINES);
}

/** The Boss's FYI lines as one line of text (a nudge is typed into a terminal, so it never carries a newline). */
function digestBlock(lines: string[]): string {
  const typed = bossDigestNudgeLines(lines);
  // A quoted wrap-up marker would make a normal nudge read as a closing one and be rebuilt without these lines.
  const kept = typed.map((l) => l.split(CLOSING_MARK).join(CLOSING_MARK.toLowerCase()).replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!kept.length) return '';
  const waiting = lines.length - typed.length;
  return ` FYI since your last nudge (no action or ack needed): ${kept.map((l, i) => `[${i + 1}] ${l}`).join(' ')}${waiting > 0 ? ` (${waiting} more older lines follow in your next nudge; the full messages are in inbox/.done)` : ''}`;
}

export function inboxNudgeText(ids: string[], recipient: 'worker' | 'boss' = 'worker', closing = false, digest: string[] = []): string {
  const fyi = recipient === 'boss' ? digestBlock(digest) : '';
  const named = ids.length ? ` — at least: ${ids.join(', ')}` : '';
  if (closing) return `${NUDGE_HEAD}${named}. ${recipient === 'boss' ? BOSS_CLOSING : WORKER_CLOSING}${fyi}`;
  // The boss IS god: telling it to "message god" told it to message itself. Its
  // escalation goes to the human instead.
  const escalate = recipient === 'boss'
    ? 'only ask the human (the ASK ME board) if you genuinely need a decision'
    : 'only message the Boss ("to":"boss") if you genuinely need a decision';
  return `${NUDGE_HEAD}${named}. Read your inbox, act on what is pending there, and file routine messages with \`hive-ack <id>...\`. An action-required notice needs \`hive-ack <id> --action "recorded action or tracked recovery"\`. Your inbox directory is authoritative: work everything still pending in it, and if a named id is already in inbox/.done/ you handled it on an earlier turn and can ignore that one. Act autonomously; ${escalate}.${fyi}`;
}

/**
 * Is this queued text an inbox-wake nudge?
 *
 * Matches the fixed head only, since every nudge carries different ids — the
 * point is to recognise the COMMAND, not one instance of it. Mirrors
 * `isCompactionCommand`, and the queue's one-pending rule leans on it the same way.
 */
export function isInboxNudge(text: string): boolean {
  return text.trim().startsWith(NUDGE_HEAD);
}

/** Queued prompts that put an agent to work: main's next-card nudge (todoNudgeText)
 *  and the limit-resume note (limitResumeText). Closing time drops them undelivered. */
const WORK_START = [/^NEXT CARD: /, /^Your .+ usage limit has reset\. Continue the work/, /^CONTEXT COMPACTED: /];

/** Queued for the Boss when a compaction finishes. A compaction that /compact typed ends
 *  at an idle prompt, and nothing else re-engages the Boss until mail arrives. */
export function bossCompactResumeText(agentDir: string): string {
  return `CONTEXT COMPACTED: your context was just summarised. Before anything else, re-orient: read ${agentDir}/my-tasks.md, ${agentDir}/memory.md and your pending inbox, and check the live roster. Finish any task you were partway through, then check on every worker with an open card: is it working, stalled, or waiting on you for a review, an answer or a merge? Act on what you find; if everything is genuinely in hand, say so in one line and wait.`;
}

export function isWorkStartPrompt(text: string): boolean {
  const t = text.trim();
  return WORK_START.some((re) => re.test(t));
}

/** Is this nudge the closing-time variant? */
export function isClosingNudge(text: string): boolean {
  return isInboxNudge(text) && text.includes(CLOSING_MARK);
}

/**
 * The text to type for a queued message given the agent's wake mode at delivery
 * time, or null to drop it. During closing time a work-start prompt is dropped. A nudge is queued long before it is typed, so the
 * closing-time state it was built under may have changed: an ACKed worker's nudge
 * is dropped, and a nudge built for the wrong side of closing time is rebuilt from
 * the inbox ids pending now. Anything that is not an inbox nudge passes through.
 */
export function nudgeForWakeMode(text: string, mode: WakeMode, ids: string[], recipient: 'worker' | 'boss'): string | null {
  if (isWorkStartPrompt(text)) return mode === 'normal' ? text : null;
  if (!isInboxNudge(text)) return text;
  if (mode === 'skip') return null;
  const closing = mode === 'closing';
  return closing === isClosingNudge(text) ? text : inboxNudgeText(ids, recipient, closing);
}
