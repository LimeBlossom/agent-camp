/** A guard deny drops the whole command, so any outbox message the command wrote was never sent. */
import type { NudgeCard } from './todoNudge';

const writesOutbox = (command: string): boolean => /\boutbox\b/.test(command) && /\.json\b/.test(command);

const DENY_NOTE = 'Nothing in this command ran, so the outbox messages it wrote (a done, a task-patch, a brief) were NOT sent. Resend them in a new command that leaves out the denied part.';

/** The deny reason the agent sees: a command that wrote outbox files also says they were not sent. */
export function denyReasonFor(reason: string, command: string): string {
  return writesOutbox(command) ? `${reason}\n${DENY_NOTE}` : reason;
}

const shortId = (id: string): string => id.match(/(\d+)$/)?.[1] ?? id;

/** Whether a card shows its worker's finished send: a done, a testsReady or a result. */
const hasDone = (c: NudgeCard & { doneAt?: unknown; testsReady?: unknown; result?: unknown }): boolean => !!(c.doneAt || c.testsReady || c.result);

/** Agents whose last outbox-writing command a guard denied, until the card shows the send or the session ends. */
export class LostSendWatch {
  private denied = new Map<string, { command: string; atMs: number }>();

  note(agentId: string, command: string, atMs: number): void {
    if (writesOutbox(command)) this.denied.set(agentId, { command, atMs });
  }

  forget(agentId: string): void {
    this.denied.delete(agentId);
  }

  /** The nudge line naming the lost send, or undefined when nothing is lost: no deny, or no doing card without a done. */
  lostFor(agentId: string, cards: readonly NudgeCard[]): string | undefined {
    if (!this.denied.has(agentId)) return undefined;
    const card = cards.find((c) => c.status === 'doing' && !hasDone(c));
    if (!card) return undefined;
    const clip = this.denied.get(agentId)!.command.replace(/\s+/g, ' ').trim().slice(0, 160);
    return `LOST SEND: a guard denied your command \`${clip}\`, and it wrote outbox files. Those messages were NOT sent, so card ${shortId(String(card.id))} has no done. Write them again in a command the guard accepts, then end your turn.`;
  }
}
