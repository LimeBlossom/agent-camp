/** The agents a Shutdown now passes as at rest. A pending shutdown is waiting on the workers that are mid-step, so
 *  their step does not refuse the request: the wrap-up lets each one finish its step, then Camp quits. */
export function shutdownNowAtRest(ptys: readonly { id: string }[], ptyToAgent: { get(id: string): string | undefined }): Set<string> {
  const agents = new Set<string>();
  for (const { id } of ptys) {
    const agent = ptyToAgent.get(id);
    if (agent) agents.add(agent);
  }
  return agents;
}
