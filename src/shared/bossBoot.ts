/** The prompts the renderer types into a booting Boss, in order. A resumed Boss keeps its thread: it is
 *  typed only a boot-resume line (the spawn's kickoff, card task-20261208164246-2418), never re-oriented.
 *  A fresh Boss gets the type-into-tui seed first, then its kickoff, else the orientation prompt unless the
 *  start already rode on argv. */
export function bossBootPrompts(i: { resumed: boolean; kickoff?: string; seedPrompt?: string; startDelivered?: boolean; initialPrompt: string }): string[] {
  if (i.resumed) return i.kickoff ? [i.kickoff] : [];
  const out: string[] = [];
  if (i.seedPrompt) out.push(i.seedPrompt);
  if (i.kickoff) out.push(i.kickoff);
  else if (!i.startDelivered) out.push(i.initialPrompt);
  return out;
}
