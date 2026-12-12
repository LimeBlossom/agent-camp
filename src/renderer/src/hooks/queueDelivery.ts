/** Run one queued delivery and acknowledge it only after the sender resolves.
 * Rejections deliberately leave the queue item untouched for the next retry. */
export async function deliverWithAcknowledgement(
  send: () => Promise<void>,
  acknowledge: () => void
): Promise<boolean> {
  try {
    await send();
    acknowledge();
    return true;
  } catch {
    return false;
  }
}

/**
 * May the drain type into this agent's terminal right now?
 *
 * The gate used to be `status === 'idle'`, full stop, and that stranded mail
 * indefinitely. `looping` is not a terminal state the agent recovers from on its
 * own — it is the circuit breaker's PIN, re-asserted on every beat for as long
 * as the agent is `constrained` or `stopped`. The PTY-quiescence fallback only
 * un-pins `working`, so a breaker-armed agent never returned to `idle` and its
 * queue never drained. Observed live: an agent over its token cap sat pinned
 * while a nudge enqueued two seconds after the message landed went undelivered
 * for minutes, until something outside the app woke it.
 *
 * That is self-defeating, because the breaker STEERS by mailing the agent it
 * armed ("stop, write a plan, send it to god"). Under the old gate the one
 * message meant to unwedge a wedged agent was exactly the message that could
 * never arrive.
 *
 * So a pinned agent is deliverable once its terminal has been silent for
 * `quiesceMs` — the same evidence the idle fallback already trusts to decide a
 * turn is over. The pin stays on the avatar and the badge; it just stops
 * doubling as a delivery lock.
 *
 * Everything else still holds the prompt:
 *   - `working` / `thinking`: mid-turn. The quiescence fallback flips a genuinely
 *     finished turn to `idle`, and then the ordinary gate applies.
 *   - `waiting` / `blocked`: an interactive prompt is on screen. The drain ends
 *     every delivery with Enter, which would ANSWER it — the same reason the
 *     one-time TUI seed refuses to type at those two statuses.
 *
 * Fails CLOSED on an unknown `ptyQuietMs` (no reading, or a PTY that has never
 * emitted): silence we cannot measure is not evidence of silence.
 */
export function canDeliverToAgent(
  status: string,
  ptyQuietMs: number | null,
  quiesceMs: number
): boolean {
  if (status === 'idle') return true;
  if (status !== 'looping') return false;
  return ptyQuietMs !== null && ptyQuietMs >= quiesceMs;
}

/** Which control gate holds queued mail: an interrupt typing its prompt holds everything,
 *  even a manual "send now"; a paused floor holds all but a manual send. */
export function queueHoldReason(
  control: { interruptPending?: boolean; autoDeliveryPaused?: boolean } | null | undefined,
  manual: boolean
): 'interrupt' | 'paused' | null {
  if (control?.interruptPending) return 'interrupt';
  if (control?.autoDeliveryPaused && !manual) return 'paused';
  return null;
}

/** The subset of a QueuedMessage this module needs. Kept structural so the
 *  gate is testable without dragging the store (and zustand) into the test. */
export interface DeliveryGateMessage {
  precondition?: 'inbox-nonempty';
}

export type PreconditionVerdict = 'send' | 'drop';

/** A message written for one CLI session (`forPtyId`) is dropped once the agent runs
 *  on another: a respawn or engine switch starts fresh, and the text named the old one. */
export function checkSession(message: { forPtyId?: string }, currentPtyId: string | undefined): PreconditionVerdict {
  if (message.forPtyId === undefined) return 'send';
  return message.forPtyId === currentPtyId ? 'send' : 'drop';
}

/** Re-check a queued message's delivery-time precondition, immediately before it
 *  is typed into a PTY.
 *
 *  A queue item is decided at enqueue time and delivered an arbitrary interval
 *  later, so some messages describe a world that may no longer exist by the time
 *  their turn comes. The inbox-wake nudge is the motivating case: an agent that
 *  is already awake routinely drains its whole inbox during the same turn the
 *  nudge was queued from, and delivering it afterwards spends a full turn
 *  discovering there is nothing to read.
 *
 *  Returns 'drop', never 'defer': a stale message left at the head of the queue
 *  would block every message behind it forever.
 *
 *  Fails OPEN. If the inbox cannot be read we send, because a spurious nudge
 *  costs one turn whereas a swallowed one can leave real mail unread
 *  indefinitely. */
export async function checkPrecondition(
  message: DeliveryGateMessage,
  readInbox: () => Promise<{ id?: string }[]>
): Promise<PreconditionVerdict> {
  if (message.precondition !== 'inbox-nonempty') return 'send';
  try {
    return (await readInbox()).length > 0 ? 'send' : 'drop';
  } catch {
    return 'send';
  }
}

/** Run `fn` unless `key` is already held in `held`; returns undefined when it
 *  was. The key is taken synchronously, before `fn` reaches its first await. */
export async function runExclusive<T>(
  held: Set<string>,
  key: string,
  fn: () => Promise<T>
): Promise<T | undefined> {
  if (held.has(key)) return undefined;
  held.add(key);
  try {
    return await fn();
  } finally {
    held.delete(key);
  }
}

/**
 * The bytes to type for `text`, before the separate Enter.
 *
 * Raw text is only safe while the TUI reads it apart from the Enter. A busy
 * Claude TUI reads both in one chunk, takes it for a paste, holds it for review
 * and turns the next Enter into a newline, so a second typing lands under the
 * first and both submit as one prompt (camp-queue-double-send). Inside paste
 * markers Claude submits on that Enter even in the same chunk. Codex needs the
 * markers for long lines; agy types them literally, so other providers send a
 * single line raw.
 */
export function ptyPayload(text: string, provider: string): string {
  const bracketed = text.includes('\n') || provider === 'codex' || provider === 'claude';
  return bracketed ? `\x1b[200~${text}\x1b[201~` : text;
}

export { createPromptSubmitWatch, pressEnterUntilSubmitted, SUBMIT_EXTRA_PRESSES, SUBMIT_MAX_WAIT_MS, SUBMIT_CONFIRM_MS } from '@shared/promptSubmit';
