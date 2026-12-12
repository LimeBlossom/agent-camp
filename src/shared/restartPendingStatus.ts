/** The restart-pending status line, for the floor tool (main) and the floor view banner. */
export interface RestartPendingStatusInput {
  /** job and eta (a clock like "16:00 CST") name the long job a holder waits on and when it ends at the latest. */
  working: ReadonlyArray<{ agentId: string; cards: readonly string[]; why?: string; detail?: string; job?: string; eta?: string }>;
  /** Open tool calls and maintenance, each naming who holds it. */
  waiting?: readonly string[];
  firedAt?: string;
  /** What the switch ends with: a restart (the default when absent) or a shutdown. */
  kind?: 'restart' | 'shutdown';
}

export function restartPendingStatus(state: RestartPendingStatusInput): string {
  if (state.firedAt) return state.kind === 'shutdown' ? 'Floor idle: shutting down now.' : 'Floor idle: restarting now.';
  const timed = state.working.filter((w) => w.job && w.eta);
  const rest = state.working.filter((w) => !(w.job && w.eta));
  const waits = timed.length
    ? `${state.kind === 'shutdown' ? 'Shutdown' : 'Restart'} waits on ${timed.map((w) => `${w.agentId}: ${w.job}, about ${w.eta}`).join('; ')}.`
    : '';
  if (rest.length) {
    const who = rest.map((w) => `${w.cards.length ? `${w.agentId} (${w.cards.join(', ')})` : w.agentId}${w.why ? ` ${w.why}` : ''}${w.detail ? ` (${w.detail})` : ''}`).join(', ');
    return `${waits ? `${waits} ` : ''}${rest.length} agent${rest.length === 1 ? '' : 's'} still working: ${who}`;
  }
  if (waits) return waits;
  if (state.waiting?.length) return `Waiting for: ${state.waiting.join(' ')}`;
  return 'Waiting for open tool calls, a merge or an autobuild to finish.';
}
