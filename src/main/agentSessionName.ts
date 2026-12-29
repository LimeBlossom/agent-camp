// One shell-safe token: the renderer may join args into a command string.
export function agentLabel(agent: { name?: string; id?: string }): string {
  return (agent.name || agent.id || '')
    .trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}

// The Boss starts Claude Code's Remote Control at launch (`--remote-control <name>`), so
// the phone can approve its prompts from the first moment. The flag's value is optional, so it
// is only added with a non-empty name: a bare flag would swallow the next argument as its name.
// A relaunch of the same args sees the flag already there and adds nothing.
export function withBossRemoteControl(args: string[], agent: { name?: string; id?: string; isGod?: boolean }): string[] {
  if (agent.isGod !== true) return args;
  if (args.some((a) => a === '--remote-control' || a.startsWith('--remote-control='))) return args;
  const label = agentLabel(agent);
  return label ? [...args, '--remote-control', label] : args;
}

// Names the Claude session after its agent (resume picker, terminal title).
export function withAgentSessionName(args: string[], agent: { name?: string; id?: string }): string[] {
  if (args.includes('--name') || args.includes('-n')) return args;
  const label = agentLabel(agent);
  return label ? [...args, '--name', label] : args;
}
