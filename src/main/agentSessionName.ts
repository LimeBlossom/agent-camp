// One shell-safe token: the renderer may join args into a command string.
export function agentLabel(agent: { name?: string; id?: string }): string {
  return (agent.name || agent.id || '')
    .trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}

// Names the Claude session after its agent (resume picker, terminal title).
export function withAgentSessionName(args: string[], agent: { name?: string; id?: string }): string[] {
  if (args.includes('--name') || args.includes('-n')) return args;
  const label = agentLabel(agent);
  return label ? [...args, '--name', label] : args;
}
