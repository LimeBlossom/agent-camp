import { hasOpenAsk } from './openAsk';
import { getUnmetDependencies } from './taskDeps';
import { cardColumnsOf, computeWaitingOn } from './waitingOn';
import { DAILY_REVIEW_KIND, isDailyReview } from './cardOrigin';
import { isTaskPriority, priorityLevel, priorityRank } from './taskPriority';
import type { TaskPriority } from './taskPriority';

/** The Tasks panel's filter bar and sort, as one view. Pure, so test/tasks-kanban-filter.test.cjs
 *  can pin it; the renderer keeps it per viewer under TASKS_VIEW_KEY. */

export type TasksSort = 'default' | 'newest' | 'oldest';
export const TASKS_SORTS: readonly TasksSort[] = ['default', 'newest', 'oldest'];
export type DateSort = 'newest' | 'oldest';
export const DATE_SORTS: readonly DateSort[] = ['newest', 'oldest'];
/** The desktop ASK ME sorts: the date sorts plus the computed priority (card 658). */
export type AskSort = DateSort | 'priority';
export const ASK_SORTS: readonly AskSort[] = ['newest', 'oldest', 'priority'];

export const SORT_LABELS: Record<TasksSort, string> = {
  default: 'Default',
  newest: 'Newest first',
  oldest: 'Oldest first'
};

/** The three filter groups the bar collapses. Each one is a header row until opened. */
export type FilterGroup = 'project' | 'assignee' | 'priority' | 'waiting' | 'origin';
export const FILTER_GROUPS: readonly FilterGroup[] = ['project', 'assignee', 'priority', 'waiting', 'origin'];

/** The origin filter's one value (card 2227): cards made from a daily-review proposal. */
export type OriginFilter = typeof DAILY_REVIEW_KIND;

/** What a card is waiting on, read from its fields each time (never stored): Lime (an open ask), another card
 *  (an unfinished dependsOn), a worker (todo, not yet started), or progress (doing, no open ask). */
export type WaitingOn = 'lime' | 'card' | 'worker' | 'progress';
export const WAITING_ON: readonly WaitingOn[] = ['lime', 'card', 'worker', 'progress'];

interface WaitCard { id: string; status?: unknown; dependsOn?: unknown; humanQA?: unknown }

/** The reason a card waits, or null for done cards and blocked cards with no ask or open dependency (a parked or reviewing card is neither in progress nor waiting on a worker). */
export function waitingOn(card: WaitCard, all: readonly WaitCard[], columnOf?: (c: unknown) => string): WaitingOn | null {
  if (card.status === 'done') return null;
  if (hasOpenAsk(card)) return 'lime';
  if (getUnmetDependencies(card as never, all as never).length > 0) return 'card';
  const waits = computeWaitingOn(card, all);
  if (waits.some((w) => w.kind === 'card')) return 'card';
  if (waits.length > 0) return null;
  const column = (columnOf ?? cardColumnsOf(all))(card);
  if (column === 'doing') return 'progress';
  if (column === 'todo') return 'worker';
  return null;
}

/** Every card's reason by id, so a filter over a column's slice still sees the whole board's dependencies. */
export function waitingReasons(all: readonly WaitCard[]): Map<string, WaitingOn | null> {
  const columnOf = cardColumnsOf(all);
  return new Map(all.map((c) => [c.id, waitingOn(c, all, columnOf)]));
}

/** How many cards wait on each reason. */
export function waitingCounts(all: readonly WaitCard[]): Record<WaitingOn, number> {
  const counts: Record<WaitingOn, number> = { lime: 0, card: 0, worker: 0, progress: 0 };
  for (const r of waitingReasons(all).values()) if (r) counts[r] += 1;
  return counts;
}

/** Chip counts for the cards a view shows, read from the same reasons map the filter and badge use. */
export function waitingCountsOver(cards: readonly WaitCard[], reasons: ReadonlyMap<string, WaitingOn | null>): Record<WaitingOn, number> {
  const counts: Record<WaitingOn, number> = { lime: 0, card: 0, worker: 0, progress: 0 };
  for (const c of cards) { const r = reasons.get(c.id); if (r) counts[r] += 1; }
  return counts;
}

/** Waiting-on reasons by card id: filterTasks reads these, else a row's own waitingOn field (the phone board). */
export type WaitingReasons = ReadonlyMap<string, WaitingOn | null>;

export interface TasksView {
  /** Project name (the card's project field), or null for every project. */
  project: string | null;
  /** A worker id, POOL_ASSIGNEE for cards with no assignee, or null for everyone. */
  assignee: string | null;
  /** A priority level (next, high, medium, low), or null for every level. */
  priority: TaskPriority | null;
  /** What the card waits on, or null for every card. */
  waiting: WaitingOn | null;
  /** Only cards made from a daily-review proposal (open, done and dropped), or null for every card. */
  origin: OriginFilter | null;
  /** Case-insensitive text matched against the card id and title. */
  query: string;
  sort: TasksSort;
  /** Which filter groups are expanded. Every group starts collapsed. */
  open: Record<FilterGroup, boolean>;
}

export const TASKS_VIEW_KEY = 'cth.tasksView';

/** The assignee filter's Pool option: matches every card with no assignee. */
export const POOL_ASSIGNEE = '__pool__';

/** The assignee filter's Retired option: matches every card whose assignee is an archived worker. */
export const RETIRED_ASSIGNEE = '__retired__';

const PRIORITY_MIN = 1;
const PRIORITY_MAX = 5;

export const DEFAULT_TASKS_VIEW: TasksView = {
  project: null, assignee: null, priority: null, waiting: null, origin: null, query: '', sort: 'default',
  open: { project: false, assignee: false, priority: false, waiting: false, origin: false }
};

interface FilterableTask {
  id: string;
  title: string;
  assignee?: string;
  /** A level word, or a board card's dot number; priorityLevel reads both. */
  priority?: unknown;
  project?: unknown;
  createdAt: string;
  /** The reason a phone board row already carries. */
  waitingOn?: WaitingOn | null;
  origin?: unknown;
}

/** Cards that pass every active filter (AND). Keeps the input order. */
export function filterTasks<T extends FilterableTask>(tasks: readonly T[], view: TasksView, reasons?: WaitingReasons, retired?: ReadonlySet<string>): T[] {
  const needle = view.query.trim().toLowerCase();
  return tasks.filter((t) => {
    if (view.project !== null && t.project !== view.project) return false;
    if (view.assignee === POOL_ASSIGNEE) {
      if (t.assignee) return false;
    } else if (view.assignee === RETIRED_ASSIGNEE) {
      if (!t.assignee || !retired?.has(t.assignee)) return false;
    } else if (view.assignee !== null && t.assignee !== view.assignee) {
      return false;
    }
    if (view.priority !== null && priorityLevel(t.priority) !== view.priority) return false;
    if (view.waiting !== null && (reasons?.get(t.id) ?? t.waitingOn ?? null) !== view.waiting) return false;
    if (view.origin !== null && !isDailyReview(t)) return false;
    if (needle && !t.id.toLowerCase().includes(needle) && !t.title.toLowerCase().includes(needle)) return false;
    return true;
  });
}

/** Compare two ISO timestamps for 'newest' (descending) or 'oldest' (ascending).
 *  Missing/unparseable timestamps sort last in both orders.
 *  phonePage.ts embeds this function's source in the page, so its body must stay
 *  self-contained: no imports, no closures over module scope, no helper calls. */
export function compareByDate(aIso: string | undefined, bIso: string | undefined, sort: DateSort): number {
  function parse(iso: string | undefined): number | null {
    if (!iso) return null;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? null : ms;
  }
  const ax = parse(aIso);
  const bx = parse(bIso);
  if (ax === null && bx === null) return 0;
  if (ax === null) return 1;
  if (bx === null) return -1;
  return sort === 'newest' ? bx - ax : ax - bx;
}

/** The ASK ME sort a stored value names: oldest or priority when chosen, else newest (the default).
 *  phonePage.ts embeds this function's source in the page, so its body must stay self-contained. */
export function askSortOrDefault(stored: unknown): AskSort {
  return stored === 'oldest' || stored === 'priority' ? stored : 'newest';
}

/** The date-only ASK ME sort the phone keeps: 'priority' is desktop-only, so it falls back to newest.
 *  phonePage.ts embeds this function's source in the page, so its body must stay self-contained. */
export function dateSortOrDefault(stored: unknown): DateSort {
  return stored === 'oldest' ? 'oldest' : 'newest';
}

/** A copy ordered by an ISO timestamp field for newest or oldest; 'default' keeps the input order. */
export function sortByDate<T>(items: readonly T[], sort: TasksSort, getDate: (item: T) => string | undefined): T[] {
  const copy = [...items];
  if (sort === 'default') return copy;
  return copy.sort((a, b) => compareByDate(getDate(a), getDate(b), sort));
}

/** Done cards share one key, so a done column keeps the harness order (the phone reverses it for newest first). */
const DONE_RANK = -1;

/** 'default' order: open cards by priority (next first), done cards in harness order. Ties keep the input order. */
function defaultRank(t: { priority?: unknown; status?: unknown }): number {
  return t.status === 'done' ? DONE_RANK : priorityRank(t.priority);
}

/** A copy ordered by createdAt for newest or oldest; 'default' ranks open cards by priority and keeps the harness
 *  order within a level, so a next card sits above older high cards in every kanban column and phone status group. */
export function sortTasks<T extends { createdAt: string; priority?: unknown; status?: unknown }>(tasks: readonly T[], sort: TasksSort): T[] {
  if (sort === 'default') return [...tasks].sort((a, b) => defaultRank(a) - defaultRank(b));
  return sortByDate(tasks, sort, (t) => t.createdAt);
}

/** Filter, then sort. Apply it to one column's cards to sort inside that column. */
export function viewTasks<T extends FilterableTask>(tasks: readonly T[], view: TasksView, reasons?: WaitingReasons, retired?: ReadonlySet<string>): T[] {
  return sortTasks(filterTasks(tasks, view, reasons, retired), view.sort);
}

/** True when a filter (not the sort) narrows the board. */
export function isFilterActive(view: TasksView): boolean {
  return view.project !== null || view.assignee !== null || view.priority !== null || view.waiting !== null || view.origin !== null || view.query.trim() !== '';
}

/** Resets the filters and keeps the sort and which groups are open. */
export function clearFilters(view: TasksView): TasksView {
  return { ...DEFAULT_TASKS_VIEW, sort: view.sort, open: { ...view.open } };
}

/** Expands or collapses one filter group. The filters are unchanged. */
export function toggleGroup(view: TasksView, group: FilterGroup): TasksView {
  return { ...view, open: { ...view.open, [group]: !view.open[group] } };
}

/** The selection a group holds (a project name, a worker id or Pool, a level), or null for "all".
 *  Read while a group is collapsed, so a hidden filter is never invisible. */
export function activeGroupValue(view: TasksView, group: FilterGroup): string | null {
  if (group === 'project') return view.project;
  if (group === 'assignee') return view.assignee;
  if (group === 'waiting') return view.waiting;
  if (group === 'origin') return view.origin;
  return view.priority;
}

/** A column header's count: "12 of 58" while a filter hides cards, else the plain count. */
export function columnCountLabel(shown: number, total: number, filtered: boolean): string {
  return filtered ? `${shown} of ${total}` : `${shown}`;
}

/** The chips the board filter offers: only the real projects (projects.json names), counted by the card's
 *  project field, busiest first. Projects with no open card are left out. */
export function boardProjectCounts(tasks: ReadonlyArray<{ project?: string }>, validProjects: readonly string[]): Array<{ project: string; count: number }> {
  return validProjects
    .map((project) => ({ project, count: tasks.filter((t) => t.project === project).length }))
    .filter((p) => p.count > 0)
    .sort((a, b) => b.count - a.count || a.project.localeCompare(b.project));
}

/** A view whose project is no longer among the offered chips (renamed, retired, or its cards all closed) would
 *  filter to nothing with no chip lit; drop it back to every project. Returns the same view when it is fine. */
export function dropStaleProject(view: TasksView, offered: ReadonlyArray<{ project: string }>): TasksView {
  if (view.project === null || offered.some((p) => p.project === view.project)) return view;
  return { ...view, project: null };
}

/** ASK ME and Backlog keep the viewer's saved project in localStorage. Once the real project list has loaded,
 *  a saved name it does not offer (an old "Other" or title-word chip) lists nothing with no chip lit: null
 *  drops it. Before the list loads (empty) the saved project is kept. */
export function settleSavedProject(saved: string | null, validProjects: readonly string[]): string | null {
  if (saved === null || validProjects.length === 0 || validProjects.includes(saved)) return saved;
  return null;
}

/** What the board applies each render: the stale-project drop, but only once both the real projects and the
 *  cards have loaded. Before either, the offered chips are empty and a good saved project would be wiped. */
export function settleProjectFilter(
  view: TasksView,
  loaded: { projects: boolean; tasks: boolean },
  offered: ReadonlyArray<{ project: string }>
): TasksView {
  if (!loaded.projects || !loaded.tasks) return view;
  return dropStaleProject(view, offered);
}

function sanitize(raw: Record<string, unknown>): TasksView {
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const level = storedPriority(raw.priority);
  const sort = TASKS_SORTS.includes(raw.sort as TasksSort) ? (raw.sort as TasksSort) : 'default';
  const stored = raw.open && typeof raw.open === 'object' ? raw.open as Record<string, unknown> : {};
  const open = Object.fromEntries(FILTER_GROUPS.map((g) => [g, stored[g] === true])) as Record<FilterGroup, boolean>;
  return {
    project: str(raw.project),
    assignee: str(raw.assignee),
    priority: level,
    waiting: WAITING_ON.includes(raw.waiting as WaitingOn) ? (raw.waiting as WaitingOn) : null,
    origin: raw.origin === DAILY_REVIEW_KIND ? DAILY_REVIEW_KIND : null,
    query: typeof raw.query === 'string' ? raw.query : '',
    sort,
    open
  };
}

/** A stored level word, or a priority number from before the level filter (1..5 dots, read as its level). */
function storedPriority(v: unknown): TaskPriority | null {
  if (isTaskPriority(v)) return v;
  if (typeof v === 'number' && Number.isInteger(v) && v >= PRIORITY_MIN && v <= PRIORITY_MAX) return priorityLevel(v);
  return null;
}

/** The saved view, or the default when nothing usable is stored. */
export function loadTasksView(storage: Pick<Storage, 'getItem'> | null): TasksView {
  if (!storage) return { ...DEFAULT_TASKS_VIEW };
  let raw: string | null;
  try { raw = storage.getItem(TASKS_VIEW_KEY); } catch { return { ...DEFAULT_TASKS_VIEW }; }
  if (!raw) return { ...DEFAULT_TASKS_VIEW };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...DEFAULT_TASKS_VIEW };
    return sanitize(parsed as Record<string, unknown>);
  } catch {
    return { ...DEFAULT_TASKS_VIEW };
  }
}

/** Keeps the view across panel close and app restart. Per viewer only: a failed write is ignored. */
export function saveTasksView(storage: Pick<Storage, 'setItem'> | null, view: TasksView): void {
  if (!storage) return;
  try { storage.setItem(TASKS_VIEW_KEY, JSON.stringify(view)); } catch { /* per-viewer nicety only */ }
}
