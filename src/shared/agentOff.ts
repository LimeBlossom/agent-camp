/** Facts that decide whether an agent is switched off: nothing can launch it, so a card assigned to it never starts (card 2113). */
export interface AgentOffFacts {
  registered: boolean;
  archived: boolean;
  /** Runs headless on the agent-sdk engine. */
  sdkEnrolled: boolean;
  /** The SDK engine refuses a wake now (credit reserve or exhausted credit). */
  sdkWakeRefused: boolean;
  /** A live or restorable PTY session exists for it. */
  hasSession: boolean;
}

export function agentSwitchedOff(f: AgentOffFacts): boolean {
  if (!f.registered || f.archived) return true;
  return f.sdkEnrolled ? f.sdkWakeRefused : !f.hasSession;
}
