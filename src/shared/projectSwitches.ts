// Lime's on/off switch per project: Camp starts and resumes nothing on a card of a project that is off.
// cardHeldOff is the one test of that; every start path asks it (test/project-switches-guard.test.cjs).

export interface ProjectSwitches {
  off: readonly string[];
  /** The saved file does not read and there is no earlier reading, so no card may start. */
  holdAll?: boolean;
  /** Why the saved file does not read. */
  fault?: string;
}

/** What the switch list and the focus note show: every project with a switch, and the switches. */
export interface ProjectSwitchState extends ProjectSwitches {
  projects: string[];
}

export type ProjectSwitchChange = { project: string; on: boolean } | { only: string } | { allOn: true };

/** Rulings and proposals are the Boss's, so this project has no switch. */
export const RULINGS_PROJECT = 'Rulings';

interface SwitchedCard { id?: unknown; project?: unknown; blocksMergesOf?: unknown; reviewOf?: { card?: unknown } | null }

/** Whether the card's project is off. A review card follows the card it reviews, and a card whose
 *  blocksMergesOf names a project that is on may run, since that project cannot merge without it. */
export function cardHeldOff(card: unknown, switches: ProjectSwitches, cards?: () => readonly unknown[]): boolean {
  if (!card || typeof card !== 'object') return false;
  if (switches.holdAll) return true;
  if (!switches.off.length) return false;
  let c = card as SwitchedCard;
  const reviewed = c.reviewOf?.card;
  if (typeof reviewed === 'string' && cards) c = (cards().find((t) => (t as SwitchedCard | null)?.id === reviewed) as SwitchedCard | undefined) ?? c;
  const off = (p: unknown): boolean => typeof p === 'string' && p !== RULINGS_PROJECT && switches.off.includes(p);
  if (!off(c.project)) return false;
  return !(typeof c.blocksMergesOf === 'string' && c.blocksMergesOf && !off(c.blocksMergesOf));
}

/** The switch list after one change, or why the change is refused. */
export function switchedOffAfter(now: ProjectSwitches, change: unknown, projects: readonly string[]): { off: string[] } | { error: string } {
  const c = (change ?? {}) as { project?: unknown; on?: unknown; only?: unknown; allOn?: unknown };
  if (c.allOn === true) return { off: [] };
  const name = c.only ?? c.project;
  if (typeof name !== 'string' || !projects.includes(name)) return { error: `no project ${String(name)}` };
  if (c.only !== undefined) return { off: projects.filter((p) => p !== name) };
  if (typeof c.on !== 'boolean') return { error: 'on must be true or false' };
  // With no reading, one switch would silently turn every other project on.
  if (now.holdAll) return { error: 'The saved switches do not read. Use Only this one or All on.' };
  const rest = now.off.filter((p) => p !== name);
  return { off: c.on ? rest : [...rest, name].sort() };
}

/** "1 of 13 on" while any project is off, else ''. */
export function switchSummary(state: ProjectSwitchState): string {
  if (state.holdAll) return 'none on';
  const on = state.projects.filter((p) => !state.off.includes(p)).length;
  return on === state.projects.length ? '' : `${on} of ${state.projects.length} on`;
}

/** The Boss's floor summary line. */
export function projectSwitchLines(s: ProjectSwitches): string[] {
  if (s.holdAll) return ['PROJECT SWITCHES UNREADABLE: Camp starts no cards until Lime resets them', ''];
  return s.off.length ? [`PROJECTS OFF: ${s.off.join(', ')} (Lime's switch: Camp starts none of their cards; leave them as they are)`, ''] : [];
}
