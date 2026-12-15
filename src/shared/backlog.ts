import { DEFAULT_PRIORITY, type TaskPriority } from './taskPriority';

/**
 * The Backlog: cards Lime has shelved for later. A shelved card carries
 * `backloggedAt` (ISO time) and stays `blocked`, so nothing that wakes or nudges a
 * worker on todo/doing cards ever picks it up. It leaves ASK ME while shelved; an
 * open question on it comes back when the card does. Pure, so
 * test/backlog.test.cjs can pin it.
 */

export const MAX_BACKLOG_TITLE = 200;
export const MAX_BACKLOG_DETAILS = 8000;

export interface BuildBacklogCardInput {
  title?: unknown;
  details?: unknown;
  project?: unknown;
}

export interface BuildBacklogCardOptions {
  validProjects: readonly string[];
  godId?: string;
  now?: string;
  rand?: () => string;
}

export type BacklogCard = {
  id: string;
  title: string;
  description?: string;
  assignee: string;
  project: string;
  dependsOn: [];
  priority: TaskPriority;
  createdAt: string;
  status: 'todo';
  backloggedAt: string;
};

export type BuildBacklogCardResult =
  | { ok: true; card: BacklogCard }
  | { ok: false; code: BacklogValidationError; error: string };

type BacklogValidationError = 'titleRequired' | 'titleTooLong' | 'detailsTooLong' | 'projectRequired';
export type BacklogAddError = BacklogValidationError | 'addError';
export type BacklogAddResult =
  | { ok: true; id: string }
  | { ok: false; code: BacklogAddError };

export function isBacklogged(t: { backloggedAt?: unknown; status?: unknown }): boolean {
  return typeof t.backloggedAt === 'string' && t.backloggedAt.length > 0 && t.status !== 'done';
}

/** The patch that shelves a card. Derived blocked comes from `backloggedAt`. */
export function backlogPatch(now: string): { backloggedAt: string } {
  return { backloggedAt: now };
}

/** Validate input and build a new shelved Backlog card (todo + backloggedAt, derived blocked, wakes nobody). */
export function buildBacklogCard(input: unknown, opts: BuildBacklogCardOptions): BuildBacklogCardResult {
  const b = (input && typeof input === 'object' ? input : {}) as BuildBacklogCardInput;
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  const details = typeof b.details === 'string' ? b.details.trim() : '';
  const project = typeof b.project === 'string' ? b.project.trim() : '';
  if (!title) return { ok: false, code: 'titleRequired', error: 'Write a title first.' };
  if (title.length > MAX_BACKLOG_TITLE) {
    return { ok: false, code: 'titleTooLong', error: `Title is over ${MAX_BACKLOG_TITLE} characters.` };
  }
  if (details.length > MAX_BACKLOG_DETAILS) {
    return { ok: false, code: 'detailsTooLong', error: `Details are over ${MAX_BACKLOG_DETAILS} characters.` };
  }
  if (!project || !opts.validProjects.includes(project)) {
    return { ok: false, code: 'projectRequired', error: 'Pick a project.' };
  }
  const now = opts.now ?? new Date().toISOString();
  const suffix = opts.rand ? opts.rand() : Math.random().toString(36).slice(2, 6);
  const id = `backlog-${now.replace(/[^0-9]/g, '').slice(0, 14)}-${suffix}`;
  const card: BacklogCard = {
    id,
    title,
    ...(details ? { description: details } : {}),
    assignee: opts.godId ?? 'god',
    project,
    dependsOn: [],
    priority: DEFAULT_PRIORITY,
    createdAt: now,
    status: 'todo',
    ...backlogPatch(now),
  };
  return { ok: true, card };
}

/** Choose the default project for the Add to Backlog selector: active filter if valid, else current if valid, else first valid. */
export function pickDefaultBacklogProject(
  activeFilter: string | null,
  validProjects: readonly string[],
  current?: string
): string {
  if (activeFilter && validProjects.includes(activeFilter)) return activeFilter;
  if (current && validProjects.includes(current)) return current;
  return validProjects[0] ?? '';
}

/** The patch that brings a card back. It stays blocked until the Boss re-plans it. */
export function unbacklogPatch(): { backloggedAt: undefined } {
  return { backloggedAt: undefined };
}

export function backlogMailBody(title: string, id: string): string {
  return `Lime moved card ${id} ("${title}") to the Backlog. Do not work it or assign it until Lime brings it back. ` +
    'If a worker is on it now, have it commit its work in progress on a branch and note on the card where that work is.';
}

export function unbacklogMailBody(title: string, id: string): string {
  return `Lime brought card ${id} ("${title}") back from the Backlog. It is still blocked: re-plan it (assignee, todo) as the board allows.`;
}

/** All tasks transitively waiting on `id` (dependents chain), cycle-safe. */
export function dependentsTree<T extends { id: string; dependsOn?: string[]; status?: string }>(
  id: string, all: T[], seen = new Set<string>()
): T[] {
  if (seen.has(id)) return [];
  seen.add(id);
  const direct = all.filter((t) => Array.isArray(t.dependsOn) && t.dependsOn.includes(id) && t.status !== 'done');
  return direct.flatMap((d) => [d, ...dependentsTree(d.id, all, seen)]);
}

/** The cards that belong on the board and in every blocked list or count: the shelved ones
 *  appear only in the Backlog tab. */
export function withoutBacklog<T extends { backloggedAt?: unknown; status?: unknown }>(tasks: readonly T[]): T[] {
  return tasks.filter((t) => !isBacklogged(t));
}

export type BacklogEditResult =
  | { ok: true; patch: { title: string; description: string } }
  | { ok: false; code: BacklogValidationError };

/** Validates an edit of a shelved card's title and details; touches nothing else. */
export function buildBacklogEditPatch(input: unknown): BacklogEditResult {
  const b = (input && typeof input === 'object' ? input : {}) as { title?: unknown; details?: unknown };
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  const description = typeof b.details === 'string' ? b.details.trim() : '';
  if (!title) return { ok: false, code: 'titleRequired' };
  if (title.length > MAX_BACKLOG_TITLE) return { ok: false, code: 'titleTooLong' };
  if (description.length > MAX_BACKLOG_DETAILS) return { ok: false, code: 'detailsTooLong' };
  return { ok: true, patch: { title, description } };
}
