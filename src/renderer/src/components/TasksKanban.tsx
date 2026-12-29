import { awaitingCloseCounts, awaitingCloseHeader } from '@shared/awaitingClose';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isBacklogged } from '@shared/backlog';
import { kanbanColumns, type KanbanStatus } from '@shared/kanbanColumns';
import { WAIT_KINDS, WAIT_KIND_LABEL } from '@shared/reviewWait';
import { cardNickname } from '@shared/cardNickname';
import { modelsLabel, type CardModelRun } from '@shared/cardModels';
import { focusLabel, focusTitle, type CardFocus } from '@shared/focusedTime';
import { NEXT_DOTS, priorityDots, priorityLevel, priorityOfDots } from '@shared/taskPriority';
import type { TaskPriority } from '@shared/taskPriority';
import { stepLabel, stepsView } from '@shared/cardSteps';
import { useTranslation } from 'react-i18next';
import { PixelPanel } from './PixelPanel';
import { PixelButton } from './PixelButton';
import { PixelBadge } from './PixelBadge';
import { Icon } from './Icon';
import { useStore } from '@/store/store';
import { MarkdownPreview } from '@/markdown/MarkdownPreview';
import { useRtl } from '@/i18n/useDirection';
import { isEffortLevel, type EffortLevel } from '@shared/effort';
import { CardEffortLabel, CardEffortPicker } from './CardEffort';
import { useCardFiles } from './cardFiles';
import { AskCode } from './AskCode';
import { OpenAskAnswer } from './OpenAskAnswer';
import { CardRelations } from './CardRelations';
import { CreditsCardRunControl } from './CreditsCardRunControl';
import { MergeProgressStrip } from './MergeProgressStrip';
import { relatedIds } from '@shared/cardRelations';
import { type VaultPass, vaultPassOf } from '@shared/vaultPass';
import { DAILY_REVIEW_KIND, DAILY_REVIEW_LABEL, dailyReviewCounts, isCardOrigin, isDailyReview, type CardOrigin } from '@shared/cardOrigin';
import {
  POOL_ASSIGNEE, RETIRED_ASSIGNEE, clearFilters, columnCountLabel, isFilterActive,
  loadTasksView, saveTasksView, viewTasks, waitingReasons, waitingCountsOver, WAITING_ON, toggleGroup, activeGroupValue, type FilterGroup, type TasksSort, type TasksView, type WaitingOn,
  boardProjectCounts, settleProjectFilter
} from '@shared/tasksFilter';
import { ProjectChip } from './AskMeTab';

/** A card on the task kanban. Mirrors HiveTask in the main/preload process —
 *  re-declared locally so the renderer doesn't reach into the preload package
 *  (same convention as store/config.ts). */
export interface HumanQA {
  q: string;
  a?: string;
  /** A backend key slot (apikey:<backend>): only the phone's masked field or Settings > Backend keys answers it. */
  secret?: string;
  askedAt?: string;
  answeredAt?: string;
  /** Set when the human dismisses the ask from the ASK ME board WITHOUT
   *  answering — the question stays on the card (history is preserved) but
   *  openQuestion() stops returning it, so the card leaves ASK ME. */
  dismissedAt?: string;
  /** askedAt of the newer ask that retired this one (set together with dismissedAt). */
  supersededBy?: string;
  /** "camp-propose" when an outside Claude session relayed the answer, "boss-chat" when the Boss recorded one Lime gave in its chat (askRelay.ts); unset when Lime typed it in Camp. */
  via?: string;
  /** Folder of the session that relayed it. */
  relayedFrom?: string;
  /** Agent id that asked (the task-patch sender). */
  askedBy?: string;
  /** "yes_no" or the option labels the ask offered. */
  answers?: 'yes_no' | string[];
  /** A claude-config ask's diff, shown behind "Show the code" (AskCode). */
  configChange?: { diff: string };
}

export interface HiveTask {
  /** Which model ran each worker session on this card (harness-recorded). */
  models?: CardModelRun[];
  /** Focused clock time per model (card 2393). */
  focus?: CardFocus;
  id: string;
  title: string;
  nickname?: string;
  description?: string;
  brief?: string;
  assignee?: string;
  assignment?: 'pool';
  status: 'todo' | 'doing' | 'blocked' | 'done';
  dependsOn: string[];
  related?: string[];
  supersededBy?: string;
  priority: number;
  createdAt: string;
  /** Short project name ("SphereSurvivors", "WWR", "CCT"), for the ASK ME filter. */
  project?: string;
  /** First-class human feedback: the god appends {q} when a card needs the
   *  human; the ASK ME view fills in {a}. Full history stays on the card. */
  humanQA?: HumanQA[];
  /** Set while Lime has the card shelved in the Backlog (shared/backlog.ts). */
  backloggedAt?: string;
  review?: { head?: string; requestedAt?: string };
  vaultPass?: VaultPass;
  parkedAt?: string;
  bossTriage?: { at?: string; reason?: string };
  askHold?: boolean;
  owedQuestion?: unknown;
  unityBroker?: unknown;
  /** A worker's park (restart, card or date); computeWaitingOn derives the Blocked column from it. */
  workerWait?: unknown;
  openBrokerRequest?: boolean;
  /** Done awaiting the Boss's verification run: computeWaitingOn and doneAwaitsBoss read it. */
  verifying?: { branch: string; since: string };
  /** A pending merge approval; kept loose like main/phone.ts. doneAwaitsBoss and mergeAsk read it. */
  approveAction?: unknown;
  /** A real date (ISO) the answer gates; the ASK ME priority reads it (card 658). */
  deadline?: string;
  difficulty?: 'easy' | 'normal' | 'hard';
  effort?: EffortLevel;
  sendBacks?: number;
  /** Work kind, ordered steps, finished steps and the tests signal: the inputs of shared/cardSteps.ts. */
  kind?: string;
  steps?: unknown;
  stepsDone?: unknown;
  testsReady?: unknown;
  /** Files saved with the card; a hotkey snip's image is kind 'snip' (main/snipCard.ts). */
  attachments?: Array<{ kind: string; path: string }>;
  /** Where the card came from, derived from its proposal (shared/cardOrigin.ts); drives the Daily review badge. */
  origin?: CardOrigin;
}

/** The card's currently open question for the human, if any. An entry the human
 *  dismissed (dismissedAt) counts as resolved, same as an answered one. */
export function openQuestion(t: HiveTask): HumanQA | undefined {
  if (!Array.isArray(t.humanQA)) return undefined;
  for (let i = t.humanQA.length - 1; i >= 0; i--) {
    const e = t.humanQA[i];
    if (e && typeof e.q === 'string' && !e.a && !e.dismissedAt) return e;
  }
  return undefined;
}

/** Waiting on the human = non-done with an unanswered question on the card, and
 *  not shelved in the Backlog. */
export function waitsOnHuman(t: HiveTask): boolean {
  return t.status !== 'done' && !!openQuestion(t) && !isBacklogged(t);
}

type Status = HiveTask['status'];

const COLUMNS: { key: KanbanStatus; labelKey: string; accent: string }[] = [
  { key: 'todo',    labelKey: 'kanban.colTodo',    accent: 'var(--cth-sky)' },
  { key: 'doing',   labelKey: 'kanban.colDoing',   accent: 'var(--cth-lemon)' },
  { key: 'review',  labelKey: 'kanban.colReview',  accent: 'var(--cth-lilac)' },
  { key: 'merging', labelKey: 'kanban.colMerging', accent: 'var(--cth-peach)' },
  { key: 'blocked', labelKey: 'kanban.colBlocked', accent: 'var(--cth-coral)' },
  { key: 'done',    labelKey: 'kanban.colDone',    accent: 'var(--cth-mint)' }
];

const POLL_MS = 5000;

/** Deterministic fallback id derived from a task's content (djb2 → base36).
 *  Used for tasks lacking a valid string id so re-parsing tasks.json on every
 *  5s poll yields the SAME id — no React key churn / card remount. Unlike
 *  shortId() (random, for brand-new tasks), this never changes across polls. */
function stableId(seed: string): string {
  let h = 5381;
  for (let i = 0; i < seed.length; i++) h = (((h << 5) + h) ^ seed.charCodeAt(i)) | 0;
  return `t-${(h >>> 0).toString(36)}`;
}

/** Normalize whatever hive:tasks returns into a typed task array. The god
 *  writes this file by hand — every field except the shape itself is optional
 *  in practice, so EVERY consumer must go through this (exported for the
 *  detail overlay; a raw card without dependsOn once crashed it). */
export function parseTasks(raw: unknown): HiveTask[] {
  const list = (raw && typeof raw === 'object' && Array.isArray((raw as { tasks?: unknown }).tasks))
    ? (raw as { tasks: unknown[] }).tasks
    : [];
  return list
    .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
    .map((t, i) => ({
      id: typeof t.id === 'string' && t.id
        ? t.id
        : stableId(`${typeof t.title === 'string' ? t.title : ''}|${typeof t.createdAt === 'string' ? t.createdAt : ''}|${i}`),
      title: typeof t.title === 'string' ? t.title : '(untitled)',
      nickname: typeof t.nickname === 'string' && t.nickname.trim() ? t.nickname.trim() : undefined,
      description: typeof t.description === 'string' ? t.description : undefined,
      ...(t.difficulty === 'easy' || t.difficulty === 'normal' || t.difficulty === 'hard' ? { difficulty: t.difficulty } : {}),
      ...(isEffortLevel(t.effort) ? { effort: t.effort } : {}),
      ...(typeof t.sendBacks === 'number' ? { sendBacks: t.sendBacks } : {}),
      ...(Array.isArray(t.models) && t.models.length ? { models: t.models.filter((m): m is CardModelRun => !!m && typeof m === 'object' && typeof (m as CardModelRun).model === 'string') } : {}),
      ...(focusLabel(t.focus) ? { focus: t.focus as CardFocus } : {}),
      assignee: typeof t.assignee === 'string' ? t.assignee : undefined,
      ...(typeof t.project === 'string' && t.project.trim() ? { project: t.project.trim() } : {}),
      ...(t.assignment === 'pool' ? { assignment: 'pool' as const } : {}),
      status: (['todo', 'doing', 'blocked', 'done'] as const).includes(t.status as Status)
        ? (t.status as Status) : 'todo',
      dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.filter((d): d is string => typeof d === 'string') : [],
      related: Array.isArray(t.related) ? relatedIds(t.related) : undefined,
      supersededBy: typeof t.supersededBy === 'string' ? t.supersededBy : undefined,
      priority: priorityDots(t.priority),
      // No invented time: a card without createdAt would show the parse time and tick on every poll.
      createdAt: typeof t.createdAt === 'string' ? t.createdAt : '',
      humanQA: Array.isArray(t.humanQA)
        ? (t.humanQA as unknown[])
          .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object' && typeof (e as { q?: unknown }).q === 'string')
          .map((e) => ({
            // An answer saves these entries back, so a field dropped here is lost from the ledger.
            ...(e as Partial<HumanQA>),
            q: e.q as string,
            // Without it the card detail offers a plain reply box for a key ask, and the key is saved as a draft.
            ...(e.secret !== undefined ? { secret: String(e.secret) } : {}),
            a: typeof e.a === 'string' ? e.a : undefined,
            askedAt: typeof e.askedAt === 'string' ? e.askedAt : undefined,
            answeredAt: typeof e.answeredAt === 'string' ? e.answeredAt : undefined,
            // Preserve a dismissal across the 5s re-parse, else the card would
            // resurface on the next poll (openQuestion would see it as open).
            dismissedAt: typeof e.dismissedAt === 'string' ? e.dismissedAt : undefined,
            supersededBy: typeof e.supersededBy === 'string' ? e.supersededBy : undefined
          }))
        : undefined,
      // Shelved in the Backlog: kanbanColumns and waitsOnHuman read it, so it must survive the parse.
      backloggedAt: typeof t.backloggedAt === 'string' && t.backloggedAt ? t.backloggedAt : undefined,
      ...(t.review && typeof t.review === 'object' ? { review: t.review as HiveTask['review'] } : {}),
      ...(vaultPassOf(t) ? { vaultPass: vaultPassOf(t) as VaultPass } : {}),
      ...(typeof t.parkedAt === 'string' && t.parkedAt ? { parkedAt: t.parkedAt } : {}),
      ...(t.bossTriage && typeof t.bossTriage === 'object' ? { bossTriage: t.bossTriage as HiveTask['bossTriage'] } : {}),
      // Held for its question to Lime: cardHold and doneAwaitsBoss read these.
      ...(t.askHold === true ? { askHold: true, owedQuestion: t.owedQuestion } : {}),
      ...(t.unityBroker !== undefined ? { unityBroker: t.unityBroker } : {}),
      ...(t.workerWait && typeof t.workerWait === 'object' ? { workerWait: t.workerWait } : {}),
      ...(typeof t.openBrokerRequest === 'boolean' ? { openBrokerRequest: t.openBrokerRequest } : {}),
      ...(t.verifying && typeof t.verifying === 'object'
        ? { verifying: t.verifying as HiveTask['verifying'] } : {}),
      ...(t.approveAction && typeof t.approveAction === 'object' ? { approveAction: t.approveAction } : {}),
      ...(typeof t.deadline === 'string' ? { deadline: t.deadline } : {}),
      kind: typeof t.kind === 'string' ? t.kind : undefined,
      steps: Array.isArray(t.steps) ? t.steps : undefined,
      stepsDone: Array.isArray(t.stepsDone) ? t.stepsDone : undefined,
      testsReady: t.testsReady && typeof t.testsReady === 'object' ? t.testsReady : undefined,
      ...(isCardOrigin(t.origin) ? { origin: t.origin } : {}),
      attachments: Array.isArray(t.attachments)
        ? (t.attachments as unknown[])
          .filter((a): a is { kind: string; path: string } => !!a && typeof a === 'object'
            && typeof (a as { kind?: unknown }).kind === 'string' && typeof (a as { path?: unknown }).path === 'string')
          .map((a) => ({ kind: a.kind, path: a.path }))
        : undefined
    }));
}

/**
 * Task kanban over hive/tasks.json — a READ surface. Polls every 5s; cards
 * carry just the title and open the app-wide detail overlay on click. The god
 * is the ledger's writer: new work enters via the dispatch box (mailed to the
 * god), never by the human inserting cards the orchestrator never heard about.
 */
export function TasksKanban() {
  const { t } = useTranslation();
  const agents = useStore((s) => s.agents);
  const [tasks, setTasks] = useState<HiveTask[]>([]);
  const [reviewWaits, setReviewWaits] = useState<{ byCard: Record<string, { kind: string; line: string; see?: string }>; counts: Record<string, number> } | null>(null);
  const [tasksLoaded, setTasksLoaded] = useState(false);
  // The real projects (projects.json): the only chips the project filter offers.
  const [validProjects, setValidProjects] = useState<string[]>([]);
  useEffect(() => { window.cth.hiveProjects().then(setValidProjects).catch(() => { /* no chips until it loads */ }); }, []);
  const board = kanbanColumns(tasks);
  const awaitingClose = awaitingCloseHeader(awaitingCloseCounts(tasks, Date.now()));
  // The filter bar and sort, kept per viewer across panel close and app restart.
  const [view, setView] = useState<TasksView>(() => loadTasksView(viewStorage()));
  const commitView = (next: TasksView) => { setView(next); saveTasksView(viewStorage(), next); };
  // Detail view: cards show just the title — clicking one opens the full
  // breakdown as an APP-WIDE overlay over the office floor (see
  // TaskDetailOverlay) — the content grows (contracts, deps, human Q&A), so it
  // gets the big stage instead of the narrow side panel.
  const openTaskDetail = useStore((s) => s.openTaskDetail);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const refresh = useCallback(async () => {
    try { setTasks(parseTasks(await window.cth.hiveTasks())); setTasksLoaded(true); } catch { /* keep last good */ }
    try { setReviewWaits(await window.cth.hiveReviewWaits()); } catch { /* keep last good */ }
  }, []);

  // Dismiss a card off the board (human-initiated). The kanban is otherwise the
  // god's to write, but a person can clear a card they no longer want tracked.
  // Main removes the named id from its latest on-disk ledger, so a webhook or
  // god card added since this renderer's last poll cannot be lost.
  const dismissTask = useCallback(async (id: string) => {
    setTasks((prev) => prev.filter((t) => t.id !== id)); // optimistic
    try {
      const result = await window.cth.hiveDeleteTask(id);
      if (!result.ok) void refresh();
    } catch { /* keep last good; the next poll re-syncs from disk */ }
  }, [refresh]);

  useEffect(() => {
    refresh();
    timer.current = setInterval(refresh, POLL_MS);
    return () => { if (timer.current) clearInterval(timer.current); };
  }, [refresh]);

  const restorableAgents = useStore((s) => s.restorableAgents);
  const archivedAgents = useStore((s) => s.archivedAgents);
  // Archived workers fold into one Retired chip; an un-archived (live) worker leaves it.
  const retiredIds = new Set(archivedAgents.map((a) => a.id).filter((id) => !agents.some((a) => a.id === id)));
  /** Resolve an assignee id to a display name — falls back to the restorable
   *  roster so a done card keeps its author's name even after that worker's
   *  terminal is gone, then to the raw id. */
  const nameFor = (id?: string): string | undefined =>
    id
      ? (agents.find((a) => a.id === id)?.name
        ?? restorableAgents.find((a) => a.id === id)?.name
        ?? id)
      : undefined;

  // Filter options come from the cards on the board (Backlog cards are not listed here).
  const onBoard = board.columns.flatMap((c) => c.cards);
  const filterActive = isFilterActive(view);
  // Reasons read the whole ledger (an unfinished dependency may sit in another column or be done).
  const reasons = waitingReasons(tasks);
  const waitCounts = waitingCountsOver(onBoard, reasons);
  // Review counts read the cards the board lists (done and dropped sit in the done column), so the chip matches the list.
  const reviewCounts = dailyReviewCounts(onBoard);
  const columns = board.columns.map((c) => ({ key: c.key, all: c.cards, shown: viewTasks(c.cards, view, reasons, retiredIds) }));
  const shownTotal = columns.reduce((n, c) => n + c.shown.length, 0);
  const projects = boardProjectCounts(onBoard, validProjects);
  // Once the real projects have loaded, a saved project that is no longer offered is dropped so the board is not empty.
  useEffect(() => {
    const next = settleProjectFilter(view, { projects: validProjects.length > 0, tasks: tasksLoaded }, projects);
    if (next !== view) commitView(next);
  });
  const poolCount = onBoard.filter((t) => !t.assignee).length;
  const retiredCount = onBoard.filter((t) => !!t.assignee && retiredIds.has(t.assignee)).length;
  const assigneeCount = (id: string) => onBoard.filter((t) => t.assignee === id).length;
  const priorityCount = (level: TaskPriority) => onBoard.filter((t) => priorityLevel(t.priority) === level).length;
  // A group's header value: its selection, or "all" while it holds none.
  const groupValue = (group: FilterGroup): string => {
    const value = activeGroupValue(view, group);
    if (value === null) return t('askMe.allProjects');
    if (group === 'assignee') return value === POOL_ASSIGNEE ? t('kanban.pool') : value === RETIRED_ASSIGNEE ? t('kanban.retired') : (nameFor(value) ?? value);
    if (group === 'waiting') return t(`kanban.waiting_${value}`);
    if (group === 'origin') return DAILY_REVIEW_LABEL;
    if (group === 'priority') return t(PRIORITY_CHIPS.find((c) => c.level === value)?.key ?? 'kanban.priorityLow');
    return value;
  };
  const assigneeIds = [...new Set(onBoard.map((t) => t.assignee).filter((a): a is string => !!a && !retiredIds.has(a)))]
    .sort((a, b) => assigneeCount(b) - assigneeCount(a) || (nameFor(a) ?? a).localeCompare(nameFor(b) ?? b));

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: 'var(--cth-paper-200)', position: 'relative' }}>
      {/* Toolbar — read-only: the god is the ledger's writer. New work enters
          through the dispatch box (which mails the god), not by the human
          inserting cards the orchestrator never heard about. */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', flexShrink: 0,
        borderBottom: '1px solid var(--cth-ink-300)'
      }}>
        <span style={{ fontFamily: 'var(--cth-font-display)', fontSize: 9, color: 'var(--cth-ink-500)' }}>
          {filterActive
            ? t('kanban.countFiltered', { shown: shownTotal, count: board.total })
            : t('kanban.count', { count: board.total })}
        </span>
        <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--cth-ink-300)' }}>
          {t('kanban.newWorkHint')}
        </span>
      </div>

      {/* Filter bar: project, assignee, priority, search and sort. The filters combine (AND). */}
      <div style={{
        display: 'flex', flexDirection: 'column', gap: 6, padding: '6px 10px', flexShrink: 0,
        borderBottom: '1px solid var(--cth-ink-300)'
      }}>
        <FilterGroupBlock label={t('kanban.filterProject')} value={groupValue('project')} open={view.open.project}
          onToggle={() => commitView(toggleGroup(view, 'project'))}>
          <ProjectChip label={t('askMe.allProjects')} count={onBoard.length} on={!view.project}
            onClick={() => commitView({ ...view, project: null })} />
          {projects.map((p) => (
            <ProjectChip key={p.project} label={p.project} count={p.count} on={view.project === p.project}
              onClick={() => commitView({ ...view, project: p.project })} />
          ))}
        </FilterGroupBlock>
        <FilterGroupBlock label={t('kanban.filterAssignee')} value={groupValue('assignee')} open={view.open.assignee}
          onToggle={() => commitView(toggleGroup(view, 'assignee'))}>
          <ProjectChip label={t('askMe.allProjects')} count={onBoard.length} on={!view.assignee}
            onClick={() => commitView({ ...view, assignee: null })} />
          <ProjectChip label={t('kanban.pool')} count={poolCount} on={view.assignee === POOL_ASSIGNEE}
            onClick={() => commitView({ ...view, assignee: POOL_ASSIGNEE })} />
          {(retiredCount > 0 || view.assignee === RETIRED_ASSIGNEE) && (
            <ProjectChip label={t('kanban.retired')} count={retiredCount} on={view.assignee === RETIRED_ASSIGNEE}
              onClick={() => commitView({ ...view, assignee: RETIRED_ASSIGNEE })} />
          )}
          {assigneeIds.map((id) => (
            <ProjectChip key={id} label={nameFor(id) ?? id} count={assigneeCount(id)} on={view.assignee === id}
              onClick={() => commitView({ ...view, assignee: id })} />
          ))}
        </FilterGroupBlock>
        <FilterGroupBlock label={t('kanban.filterPriority')} value={groupValue('priority')} open={view.open.priority}
          onToggle={() => commitView(toggleGroup(view, 'priority'))}>
          <ProjectChip label={t('askMe.allProjects')} count={onBoard.length} on={view.priority === null}
            onClick={() => commitView({ ...view, priority: null })} />
          {PRIORITY_CHIPS.map(({ level, key }) => (
            <ProjectChip key={level} label={t(key)} count={priorityCount(level)}
              on={view.priority === level} onClick={() => commitView({ ...view, priority: level })} />
          ))}
        </FilterGroupBlock>
        <FilterGroupBlock label={t('kanban.filterWaiting')} value={groupValue('waiting')} open={view.open.waiting}
          onToggle={() => commitView(toggleGroup(view, 'waiting'))}>
          <ProjectChip label={t('askMe.allProjects')} count={onBoard.length} on={view.waiting === null}
            onClick={() => commitView({ ...view, waiting: null })} />
          {WAITING_ON.map((w) => (
            <ProjectChip key={w} label={t(`kanban.waiting_${w}`)} count={waitCounts[w]}
              on={view.waiting === w} onClick={() => commitView({ ...view, waiting: w })} />
          ))}
        </FilterGroupBlock>
        <FilterGroupBlock label={t('kanban.filterOrigin')} value={groupValue('origin')} open={view.open.origin}
          onToggle={() => commitView(toggleGroup(view, 'origin'))}>
          <ProjectChip label={t('askMe.allProjects')} count={onBoard.length} on={view.origin === null}
            onClick={() => commitView({ ...view, origin: null })} />
          <ProjectChip label={DAILY_REVIEW_LABEL} count={reviewCounts.open + reviewCounts.done + reviewCounts.dropped}
            on={view.origin === DAILY_REVIEW_KIND} onClick={() => commitView({ ...view, origin: DAILY_REVIEW_KIND })} />
          <span data-origin-counts style={{ alignSelf: 'center', fontSize: 10, color: 'var(--cth-ink-500)' }}>
            {t('kanban.originCounts', reviewCounts)}
          </span>
        </FilterGroupBlock>
        <FilterRow label={t('kanban.filterSearch')}>
          <input
            value={view.query}
            onChange={(e) => commitView({ ...view, query: e.target.value })}
            placeholder={t('kanban.searchPlaceholder')}
            aria-label={t('kanban.filterSearch')}
            style={{ ...inputStyle, flex: '1 1 200px', width: 'auto', minWidth: 0 }}
          />
          <select
            value={view.sort}
            onChange={(e) => commitView({ ...view, sort: e.target.value as TasksSort })}
            aria-label={t('kanban.sortLabel')}
            style={{
              padding: '4px 6px', background: 'var(--cth-paper-100)', border: 'none',
              boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', fontFamily: 'var(--cth-font-ui)',
              fontSize: 12, color: 'var(--cth-ink-900)', cursor: 'pointer'
            }}
          >
            <option value="default">{t('kanban.sortDefault')}</option>
            <option value="newest">{t('kanban.sortNewest')}</option>
            <option value="oldest">{t('kanban.sortOldest')}</option>
          </select>
          <PixelButton variant="ghost" size="sm" disabled={!filterActive} onClick={() => commitView(clearFilters(view))}>
            {t('kanban.clearFilters')}
          </PixelButton>
        </FilterRow>
      </div>

      {/* Columns */}
      <div style={{
        flex: 1, minHeight: 0, display: 'flex', gap: 8, padding: 10, overflowX: 'auto'
      }}>
        {COLUMNS.map((col) => {
          const colView = columns.find((c) => c.key === col.key);
          const cards = colView?.shown ?? [];
          const total = colView?.all.length ?? 0;
          return (
            <div key={col.key} style={{
              flex: '1 1 0', minWidth: 170, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column',
              background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
            }}>
              <div style={{
                display: 'flex', alignItems: 'center', gap: 6, padding: '5px 8px 4px',
                background: col.accent, boxShadow: 'inset 0 -1px 0 var(--cth-ink-900)',
                fontFamily: 'var(--cth-font-display)', fontSize: 9, color: 'var(--cth-ink-900)'
              }}>
                {t(col.labelKey)}
                {col.key === 'review' && reviewWaits && WAIT_KINDS.filter((k) => reviewWaits.counts[k]).map((k) => (
                  <span key={k} data-wait-count={k} title={k} style={{
                    fontSize: 9, padding: '0 3px', fontFamily: 'var(--cth-font-ui)',
                    background: k === 'stranded' ? '#c0392b' : 'var(--cth-paper-100)', color: k === 'stranded' ? '#fff' : 'var(--cth-ink-900)'
                  }}>{reviewWaits.counts[k]} {WAIT_KIND_LABEL[k]}</span>
                ))}
                {col.key === 'blocked' && awaitingClose && <span style={{ marginLeft: 6, fontSize: 10, fontFamily: 'var(--cth-font-ui)' }}>{awaitingClose}</span>}
                <span style={{ marginLeft: 'auto', fontSize: 11, fontFamily: 'var(--cth-font-ui)' }}>{columnCountLabel(cards.length, total, filterActive)}</span>
              </div>
              {col.key === 'merging' && <MergeProgressStrip />}
              <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {cards.length === 0 && (
                  <div style={{ fontSize: 12, color: 'var(--cth-ink-300)', textAlign: 'center', padding: '8px 0' }}>—</div>
                )}
                {cards.map((t) => (
                  <TaskCard
                    key={t.id}
                    task={t}
                    accent={col.accent}
                    assigneeName={nameFor(t.assignee)}
                    waiting={reasons.get(t.id) ?? null}
                    wait={col.key === 'review' ? reviewWaits?.byCard[t.id] : undefined}
                    onOpenCard={openTaskDetail}
                    onOpen={() => openTaskDetail(t.id)}
                    onDismiss={() => dismissTask(t.id)}
                  />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** One collapsible filter group: a header row with its label and selection, and its chips when open. */
function FilterGroupBlock({ label, value, open, onToggle, children }: {
  label: string; value: string; open: boolean; onToggle: () => void; children: React.ReactNode;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        style={{
          alignSelf: 'flex-start', display: 'flex', alignItems: 'center', gap: 6, padding: 0,
          border: 'none', background: 'transparent', cursor: 'pointer',
          fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-900)'
        }}
      >
        <span style={{ fontFamily: 'var(--cth-font-display)', fontSize: 8, color: 'var(--cth-ink-500)' }}>{label}</span>
        <span>{value}</span>
        <span aria-hidden="true" style={{ color: 'var(--cth-ink-500)' }}>{open ? '▾' : '▸'}</span>
      </button>
      {open && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>{children}</div>}
    </div>
  );
}

/** One labelled row of the filter bar; the chips wrap onto the next line on a narrow panel. */
function FilterRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
      <span style={{ fontFamily: 'var(--cth-font-display)', fontSize: 8, color: 'var(--cth-ink-500)', minWidth: 64 }}>{label}</span>
      {children}
    </div>
  );
}

/** The per-viewer view store; null when the renderer has no localStorage. */
function viewStorage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

// ─── Card ────────────────────────────────────────────────────────────────────
// Deliberately minimal — a colored status edge, the task id, the title, a
// whisper of an assignee. Everything else (the full contract, deps, controls)
// lives in the detail view a click away: a kanban card can carry little more
// than a title.

export function TaskCard({ task, accent, assigneeName, waiting, wait, onOpenCard, onOpen, onDismiss }: {
  task: HiveTask;
  /** Card 869: what a Review card waits on (reviewWaitView). */
  wait?: { kind: string; line: string; see?: string };
  onOpenCard: (id: string) => void;
  waiting: WaitingOn | null;
  accent: string;
  assigneeName?: string;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div style={{ position: 'relative', display: 'flex' }}>
      <button
        onClick={onOpen}
        title={t('kanban.openTaskDetails')}
        style={{
          flex: 1, minWidth: 0,
          display: 'flex', alignItems: 'stretch', gap: 0, padding: 0,
          border: 'none', cursor: 'pointer', textAlign: 'left',
          background: 'var(--cth-paper-100)',
          boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)'
        }}
      >
        <span style={{ width: 4, flexShrink: 0, background: accent, boxShadow: 'inset -1px 0 0 var(--cth-ink-700)' }} />
        <span style={{ flex: 1, minWidth: 0, padding: '6px 18px 6px 7px', display: 'flex', flexDirection: 'column', gap: 2 }}>
          {/* The id the god writes into tasks.json (bmt-12, or a synthetic
              t-xxxx). Cards get referred to by id in dispatches and in Slack,
              so it has to be readable without opening the detail view. Mono
              because it's an identifier you retype. Sits inside the text
              column, so the 18px right padding keeps it clear of the ✕ and
              the '?' badge. */}
          <span style={{
            fontFamily: 'var(--cth-font-mono)', fontSize: 10,
            color: 'var(--cth-ink-500)'
          }}>{task.id}</span>
          <span style={{
            fontFamily: 'var(--cth-font-ui)', fontSize: 12, lineHeight: '16px',
            color: 'var(--cth-ink-900)',
            display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden'
          }}>{task.title}</span>
          <span style={{ fontSize: 9, color: 'var(--cth-ink-500)' }}>{task.difficulty ?? 'normal'} · <CardEffortLabel task={task} /> · send-backs {task.sendBacks ?? 0}</span>
          {wait && (
            <span data-wait-kind={wait.kind} style={{
              fontSize: 10, lineHeight: '13px', padding: '1px 3px', color: 'var(--cth-ink-900)',
              ...(wait.kind === 'stranded' ? { outline: '2px solid #c0392b', background: 'var(--cth-paper-200)', fontWeight: 600 } : {})
            }}>
              {wait.line}
              {wait.see && (
                <span role="link" tabIndex={0} style={{ marginLeft: 4, textDecoration: 'underline', cursor: 'pointer' }}
                  onClick={(e) => { e.stopPropagation(); onOpenCard(wait.see as string); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); onOpenCard(wait.see as string); } }}>open</span>
              )}
            </span>
          )}
          {waiting && (
            <span data-waiting={waiting} title={t('kanban.waitingBadgeTitle')} style={{ alignSelf: 'flex-start', fontSize: 9, padding: '1px 4px', fontFamily: 'var(--cth-font-display)', background: waiting === 'lime' ? 'var(--cth-lilac)' : 'var(--cth-paper-200)', color: 'var(--cth-ink-900)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
              {t(`kanban.waiting_${waiting}`)}
            </span>
          )}
          {isDailyReview(task) && (
            <span data-origin={DAILY_REVIEW_KIND} style={{ alignSelf: 'flex-start', fontSize: 9, padding: '1px 4px', fontFamily: 'var(--cth-font-display)', background: 'var(--cth-sky)', color: 'var(--cth-ink-900)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
              {DAILY_REVIEW_LABEL}
            </span>
          )}
          {(assigneeName || (task.assignment === 'pool' && !task.assignee)) && (
            <span style={{ fontSize: 10, color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-display)' }}>
              {(assigneeName ?? t('kanban.pool')).toUpperCase()}
            </span>
          )}
        </span>
        {waitsOnHuman(task) && (
          <span title={t('kanban.needsYouTitle')} style={{
            alignSelf: 'center', marginRight: 18, flexShrink: 0,
            fontFamily: 'var(--cth-font-display)', fontSize: 10, padding: '2px 5px 1px',
            background: 'var(--cth-lilac)', color: 'var(--cth-ink-900)',
            boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
          }}>?</span>
        )}
      </button>
      {/* Dismiss — sibling button (not nested) so it never triggers onOpen. */}
      <button
        onClick={(e) => { e.stopPropagation(); onDismiss(); }}
        title={t('kanban.dismissTitle')}
        aria-label={t('kanban.dismissAria')}
        style={{
          position: 'absolute', top: 0, right: 0, width: 16, height: 16, padding: 0,
          display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1,
          border: 'none', cursor: 'pointer', background: 'transparent',
          color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-ui)', fontSize: 12
        }}
        onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--cth-coral)'; }}
        onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--cth-ink-500)'; }}
      >✕</button>
    </div>
  );
}

// ─── Detail view ─────────────────────────────────────────────────────────────
/** The priority filter's chips, highest first. Level words, never the dot number. */
const PRIORITY_CHIPS = [
  { level: 'next', key: 'kanban.priorityNext' },
  { level: 'high', key: 'kanban.priorityHigh' },
  { level: 'medium', key: 'kanban.priorityMedium' },
  { level: 'low', key: 'kanban.priorityLow' }
] as const;

// The full breakdown of one task: status, assignee, priority, the complete
// description (the god writes 4-part dispatch contracts in there — preserved
// line by line), dependencies resolved to their titles, the human Q&A trail,
// and the move/assign controls that used to crowd every card. Rendered as an
// APP-WIDE overlay (over the office floor) — this content grows, so it gets
// the big stage instead of the narrow side panel. Exported for App's
// TaskDetailOverlay; opened via the store's openTaskDetail from anywhere.

export function TaskDetail({ task, all, assigneeName, onMove, onAssign, onClose }: {
  task: HiveTask;
  all: HiveTask[];
  assigneeName?: string;
  onMove: (s: Status) => void;
  onAssign: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const rtl = useRtl();
  const { rootsFor } = useCardFiles();
  const col = COLUMNS.find((c) => c.key === task.status) ?? COLUMNS[0];
  // Belt + suspenders: parseTasks normalizes these, but the ledger is a
  // hand-written file — never trust a card's shape at the point of use.
  const deps = (task.dependsOn ?? [])
    .map((id) => all.find((t) => t.id === id))
    .filter((t): t is HiveTask => !!t);
  const created = new Date(task.createdAt);
  const steps = stepsView(task);
  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 280,
        background: 'rgba(26, 19, 32, 0.6)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24
      }}
    >
      <div onClick={(e) => e.stopPropagation()} style={{ width: 720, maxWidth: '94vw', maxHeight: '90vh', display: 'flex' }}>
        <PixelPanel variant="dialog" title={t('kanban.taskTitle')} noPadding style={{ display: 'flex', flexDirection: 'column', width: '100%', minHeight: 0 }}>
          <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, overflowY: 'auto' }}>
            {/* Title under a status-colored bar */}
            <div style={{ borderLeft: `4px solid ${col.accent}`, paddingLeft: 8 }}>
              <div style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 15, lineHeight: '20px', color: 'var(--cth-ink-900)' }}>
                {task.title}
              </div>
            </div>

            {/* Fact row */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {/* The id leads the row for the same reason it leads on the card:
                  it is the handle every dispatch and every message uses to name
                  this task, so it should be the first thing here too. */}
              <span style={{
                fontFamily: 'var(--cth-font-mono)', fontSize: 10, color: 'var(--cth-ink-500)'
              }}>{task.id}</span>
              {task.nickname && (
                <span style={{
                  fontFamily: 'var(--cth-font-mono)', fontSize: 10, padding: '1px 5px',
                  background: 'var(--cth-paper-200)', color: 'var(--cth-ink-700)',
                  boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)'
                }}>{task.nickname}</span>
              )}
              <span style={{
                fontFamily: 'var(--cth-font-display)', fontSize: 8, padding: '2px 6px 1px',
                background: col.accent, color: 'var(--cth-ink-900)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
              }}>{t(col.labelKey)}</span>
              {assigneeName
                ? <PixelBadge status="working" label={assigneeName} />
                : <span style={{ fontSize: 11, color: 'var(--cth-ink-300)' }}>{t(task.assignment === 'pool' && !task.assignee ? 'kanban.pool' : 'kanban.unassigned')}</span>}
              <PriorityDots level={Math.max(1, Math.min(NEXT_DOTS, task.priority))} />
              <select aria-label={t('kanban.filterPriority')} value={priorityOfDots(task.priority)}
                onChange={(e) => { void window.cth.hivePatchTask(task.id, { priority: e.target.value as TaskPriority }); }}
                style={{ ...inputStyle, width: 'auto', padding: '1px 4px', fontSize: 11 }}>
                {PRIORITY_CHIPS.map(({ level, key }) => <option key={level} value={level}>{t(key)}</option>)}
              </select>
              <CardEffortPicker task={task} />
              <span style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-display)' }}>
                {isNaN(created.getTime()) ? '' : created.toLocaleString()}
              </span>
            </div>

            {/* The contract — preserved line by line */}
            <div style={{
              padding: 10, background: 'var(--cth-paper-100)',
              boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
              fontFamily: 'var(--cth-font-mono)', fontSize: 12, lineHeight: '18px',
              color: 'var(--cth-ink-900)', whiteSpace: 'pre-wrap', wordBreak: 'break-word'
            }} dir={rtl ? 'auto' : undefined}>
              {task.description?.trim() || <span style={{ color: 'var(--cth-ink-300)' }}>{t('kanban.noDescription')}</span>}
            </div>

            <CardRelations task={task} all={all} />

            {task.models && task.models.length > 0 && (
              <div data-testid="card-models" style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 12, color: 'var(--cth-ink-700)' }}>
                {t('kanban.modelsLabel')}: {modelsLabel(task.models)}
              </div>
            )}

            {task.vaultPass && (
              <div data-testid="card-vault-pass" style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 12, color: 'var(--cth-ink-700)' }}>
                {t('kanban.vaultPassLabel')}: {task.vaultPass.state === 'done' ? task.vaultPass.verdict : t(task.vaultPass.sentAt ? 'kanban.vaultPassSent' : 'kanban.vaultPassQueued')}
              </div>
            )}

            {focusLabel(task.focus) && (
              <div data-testid="card-focus" title={focusTitle(task.focus)} style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 12, color: 'var(--cth-ink-700)', cursor: 'help' }}>
                {t('kanban.focusLabel')}: {focusLabel(task.focus)}
              </div>
            )}

            {/* A hotkey snip: the image itself, since the description only holds its path */}
            {task.attachments?.filter((a) => a.kind === 'snip').map((a) => (
              <MarkdownPreview key={a.path} source={`![snip](${a.path})`} variant="card" roots={rootsFor(task)} />
            ))}

            {/* The human Q&A trail — every decision documented on the card.
                Rendered as markdown (card variant), matching the ASK ME tab the
                "view earlier answers" link arrives from. */}
            {(task.humanQA?.length ?? 0) > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ fontFamily: 'var(--cth-font-display)', fontSize: 8, color: 'var(--cth-ink-500)' }}>
                  {t('kanban.humanQA')}
                </div>
                {task.humanQA!.map((e, i) => (
                  <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <div style={{
                      display: 'flex', gap: 6, padding: '5px 7px',
                      background: 'var(--cth-lilac-light, #ece2f5)',
                      boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                      fontSize: 12, lineHeight: '17px', color: 'var(--cth-ink-900)'
                    }}>
                      <span style={{ fontFamily: 'var(--cth-font-display)', fontSize: 8, flexShrink: 0, marginTop: 2 }}>Q</span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <MarkdownPreview source={e.q} variant="card" />
                      </div>
                    </div>
                    <AskCode open={e} />
                    {e.a ? (
                      <div style={{
                        display: 'flex', gap: 6, padding: '5px 7px',
                        background: 'var(--cth-mint-light, #d9eed9)',
                        boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                        fontSize: 12, lineHeight: '17px', color: 'var(--cth-ink-900)'
                      }}>
                        <span style={{ fontFamily: 'var(--cth-font-display)', fontSize: 8, flexShrink: 0, marginTop: 2 }}>A</span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <MarkdownPreview source={e.a} variant="card" />
                        </div>
                      </div>
                    ) : !e.dismissedAt && (
                      <OpenAskAnswer task={task} open={e} />
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Steps, the current one marked: the assignee's engine follows its kind */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ fontFamily: 'var(--cth-font-display)', fontSize: 8, color: 'var(--cth-ink-500)' }}>
                {t('kanban.steps')}
              </div>
              {steps.map((st) => (
                <div key={st.number} style={{
                  display: 'flex', alignItems: 'center', gap: 6, padding: '3px 6px',
                  background: st.state === 'current' ? 'var(--cth-lemon)' : 'var(--cth-cream-200)',
                  boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                  fontSize: 12, color: st.state === 'todo' ? 'var(--cth-ink-500)' : 'var(--cth-ink-900)',
                  textDecoration: st.state === 'done' ? 'line-through' : undefined
                }}>
                  <span style={{ fontFamily: 'var(--cth-font-display)', fontSize: 8, flexShrink: 0 }}>{st.state === 'current' ? '>' : st.state === 'done' ? 'x' : ' '}</span>
                  <span>{stepLabel({ ...st, total: steps.length })}</span>
                  {st.difficulty && <span style={{ fontSize: 9, color: 'var(--cth-ink-500)' }}>{st.difficulty}</span>}
                  {st.effort && <span style={{ fontSize: 9, color: 'var(--cth-ink-500)' }}>effort {st.effort}</span>}
                </div>
              ))}
            </div>

            {/* Dependencies, resolved to titles */}
            {deps.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ fontFamily: 'var(--cth-font-display)', fontSize: 8, color: 'var(--cth-ink-500)' }}>
                  {t('kanban.dependsOn')}
                </div>
                {deps.map((d) => {
                  const dc = COLUMNS.find((c) => c.key === d.status) ?? COLUMNS[0];
                  return (
                    <div key={d.id} style={{
                      display: 'flex', alignItems: 'center', gap: 6, padding: '3px 6px',
                      background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                      fontSize: 12, color: 'var(--cth-ink-700)'
                    }}>
                      <span style={{ width: 8, height: 8, background: dc.accent, boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', flexShrink: 0 }} />
                      <span title={d.title} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{cardNickname(d) || d.title}</span>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Promo credits runner */}
            <CreditsCardRunControl cardId={task.id} />

            {/* Controls */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <select
                value={task.status}
                onChange={(e) => onMove(e.target.value as Status)}
                style={{
                  flex: 1, padding: '4px 6px', background: 'var(--cth-paper-100)', border: 'none',
                  boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', fontFamily: 'var(--cth-font-ui)',
                  fontSize: 12, color: 'var(--cth-ink-900)', cursor: 'pointer'
                }}
              >
                {COLUMNS.filter((c): c is typeof c & { key: Status } => c.key !== 'review' && c.key !== 'merging').map((c) => (<option key={c.key} value={c.key}>{t(c.labelKey).toLowerCase()}</option>))}
              </select>
              <PixelButton variant="secondary" size="sm" onClick={onAssign}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                  <Icon name="arrow-right" /> {t('kanban.assign')}
                </span>
              </PixelButton>
              <PixelButton variant="ghost" size="sm" onClick={onClose}>{t('common.close')}</PixelButton>
            </div>
          </div>
        </PixelPanel>
      </div>
    </div>
  );
}

function PriorityDots({ level }: { level: number }) {
  const { t } = useTranslation();
  // 1 = lowest, 5 = highest. Warmer fill as priority climbs.
  const color = level > 5 ? 'var(--cth-lilac)' : level >= 4 ? 'var(--cth-coral)' : level === 3 ? 'var(--cth-lemon)' : 'var(--cth-mint)';
  return (
    <span title={level > 5 ? t('kanban.priorityNext') : t('kanban.priority', { level })} style={{ display: 'inline-flex', gap: 1, flexShrink: 0, marginTop: 2 }}>
      {Array.from({ length: Math.max(5, level) }, (_, i) => i + 1).map((i) => (
        <span key={i} style={{
          width: 4, height: 8,
          background: i <= level ? color : 'var(--cth-cream-200)',
          boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
        }} />
      ))}
    </span>
  );
}

const inputStyle: React.CSSProperties = {
  width: '100%', padding: '6px 8px', background: 'var(--cth-paper-100)', border: 'none',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', fontFamily: 'var(--cth-font-ui)',
  fontSize: 12, lineHeight: '17px', color: 'var(--cth-ink-900)', outline: 'none', boxSizing: 'border-box'
};

const selectStyle: React.CSSProperties = {
  padding: '3px 6px', background: 'var(--cth-paper-100)', border: 'none',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', fontFamily: 'var(--cth-font-ui)',
  fontSize: 12, color: 'var(--cth-ink-900)', cursor: 'pointer'
};

const labelStyle: React.CSSProperties = {
  fontFamily: 'var(--cth-font-display)', fontSize: 8, color: 'var(--cth-ink-500)'
};
