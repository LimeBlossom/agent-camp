/** The id a hire with this name gets, with the agent's own suffix. An id without one ('god', 'pichu') never changes. */
export function renamedId(id: string, name: string): string {
  const at = id.lastIndexOf('-');
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return at < 0 || !slug ? id : slug + id.slice(at);
}

/** A rename that waits for the next restart. No character: the agent keeps its own. */
export interface QueuedRename { name: string; character?: string }

/** The rename the next restart will make once this form is saved, or null. The form queues one only for a changed name that
 *  gives a new id; an agent's own name never does, also when it does not match the id. */
export function waitingRename(agent: { id: string; name: string; character?: string }, form: { name: string; character?: string }, queued: QueuedRename | null): QueuedRename | null {
  const name = form.name.trim();
  if (!name || name === agent.name || renamedId(agent.id, name) === agent.id) return queued;
  const character = form.character !== agent.character ? form.character : queued?.character;
  return { name, ...(character ? { character } : {}) };
}
