// Weekly hot file check (card camp-weekly-hot-file-check): rank source files by commits and fix commits, and file one
// read-only pool review for each file that newly stands out. A rule decides it, so no agent has to remember to look.

import { dirname, join } from 'path';
import { normalizeHotFileReview, type HotFileReviewSettings } from '../shared/hotFileSettings';
import { previousWeeklyFireMs } from '../shared/weeklySchedule';
import type { GateGit } from './gateConflict';
import { HOT_FILE_SEED, HOT_FILE_SEED_AT } from './hotFileSeed';
import type { HiveTask } from './hiveTypes';

export { normalizeHotFileReview, type HotFileReviewSettings };
export type HotFileProject = keyof typeof HOT_FILE_SEED;

const DAYS_PER_WEEK = 7;
const DAY_MS = 24 * 60 * 60_000;
/** Local time of day a weekly slot falls due. */
const SLOT_MINUTE = 9 * 60;
/** A project runs at most once a week, a changed day included. The hour is for a clock change between two slots. */
const MIN_SLOT_GAP_MS = DAYS_PER_WEEK * DAY_MS - 60 * 60_000;
/** A commit touching more matching files than this is a sweep: it says nothing about any one of them. */
const SWEEP_FILES = 40;
const CARD_FIXES_SHOWN = 30;
const CARD_PARTNERS_SHOWN = 10;

const SOURCE: Record<HotFileProject, RegExp> = {
  PokeCamp: /^src\/.*\.(ts|tsx|cjs|js)$/,
  WWR: /^(Core|Assets\/_Project\/Scripts)\/.*\.cs$/
};
const SKIPPED = /(^|\/)(tests?|__tests__|editor|generated|docs)\/|\.(test|spec)\.[a-z]+$|\.d\.ts$/i;
/** A C# test file carries a Test or Tests suffix with a capital T: Contest.cs and Latest.cs are source. */
const CS_TEST_FILE = /Tests?\.cs$/;
const isSource = (project: HotFileProject, file: string): boolean => SOURCE[project].test(file) && !SKIPPED.test(file) && !CS_TEST_FILE.test(file);
const FIX_SUBJECT = /\b(fix(es|ed|ing)?|bugs?|bugfix|crash(es|ed|ing)?|wrong(ly)?|stuck|regress\w*|missing|leak(s|ed|ing)?|race[sd]?|hang(s|ing)?|hung|broken?|no longer)\b/i;

interface Commit { hash: string; at: number; subject: string; files: string[] }
interface Ranked { file: string; commits: number; fixes: number }
interface Pick { file: string; cardId: string }

interface ProjectState {
  lastSlot?: number;
  ranking: Ranked[];
  /** file -> when it was last reviewed (ms). Only fixes after this count. */
  reviewed: Record<string, number>;
  /** file -> its review card, until that card reports or goes away. */
  filed: Record<string, { cardId: string; at: number }>;
  /** Written before any card is added, so a rerun files the same picks and no others. */
  plan?: { slot: number; at: number; picks: Pick[] };
  /** The last slot the Boss was told about a failure in. */
  failSlot?: number;
}

interface State { projects: Partial<Record<HotFileProject, ProjectState>> }

type Card = Partial<HiveTask> & { id?: string };

export interface HotFileReviewDeps {
  now(): number;
  /** The raw config value; bad parts fall back to defaults. */
  settings: unknown;
  repos: Array<{ project: HotFileProject; path: string; ref: string }>;
  git: GateGit;
  statePath: string;
  fs: { read(path: string): string; write(path: string, data: string): void; rename(from: string, to: string): void };
  hive: {
    tasks(): unknown;
    addTask(card: HiveTask, refused?: (why: string) => void): boolean;
    archivedCard(id: string): Record<string, unknown> | undefined;
  };
  informBoss(subject: string, body: string): void;
  log(row: Record<string, unknown>): void;
}

/** Failures already told in this process: the state file may be the thing that cannot be written. */
const toldHere = new Set<string>();
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** null: the file could not be read, so leave it alone and try again on the next beat. */
function loadState(deps: HotFileReviewDeps): State | null {
  let text: string;
  try {
    text = deps.fs.read(deps.statePath);
  } catch (e) {
    if ((e as { code?: unknown }).code === 'ENOENT') return { projects: {} };
    deps.log({ kind: 'hot-file-state-unreadable', error: messageOf(e) });
    return null;
  }
  try {
    const parsed = JSON.parse(text) as State;
    if (parsed && typeof parsed.projects === 'object' && parsed.projects) return parsed;
  } catch { /* set aside below */ }
  const aside = join(dirname(deps.statePath), `hot-file-review.corrupt-${deps.now()}.json`);
  try {
    deps.fs.rename(deps.statePath, aside);
  } catch (e) {
    deps.log({ kind: 'hot-file-state-unreadable', error: messageOf(e) });
    return null;
  }
  deps.log({ kind: 'hot-file-state-corrupt', aside });
  return { projects: {} };
}

function freshProject(project: HotFileProject): ProjectState {
  return { ranking: [], reviewed: Object.fromEntries(HOT_FILE_SEED[project].map((f) => [f, HOT_FILE_SEED_AT])), filed: {} };
}

/** The window's commits (sweeps left out) and the source files the ref holds now; a string is why git failed. */
async function readHistory(deps: HotFileReviewDeps, repo: HotFileReviewDeps['repos'][number], months: number): Promise<{ commits: Commit[]; present: Set<string> } | string> {
  const since = new Date(deps.now());
  since.setMonth(since.getMonth() - months);
  const quote = ['-c', 'core.quotepath=false'];
  const log = await deps.git(repo.path, [...quote, 'log', '--no-merges', '--name-only', '--format=%x01%h%x09%ct%x09%s', `--since=${since.toISOString()}`, repo.ref, '--']);
  if (log.status !== 0) return log.stderr.trim() || 'git log failed';
  const tree = await deps.git(repo.path, [...quote, 'ls-tree', '-r', '--name-only', repo.ref]);
  if (tree.status !== 0) return tree.stderr.trim() || 'git ls-tree failed';
  const commits: Commit[] = [];
  for (const block of log.stdout.split('\x01').slice(1)) {
    const [head, ...names] = block.split('\n');
    const [hash, seconds, ...subject] = head.split('\t');
    const files = names.filter((f) => f && isSource(repo.project, f));
    if (!files.length || files.length > SWEEP_FILES) continue;
    commits.push({ hash, at: Number(seconds) * 1000, subject: subject.join('\t'), files });
  }
  return { commits, present: new Set(tree.stdout.split('\n')) };
}

const countsAsFix = (commit: Commit, since: number): boolean => commit.at > since && FIX_SUBJECT.test(commit.subject);
const fixesSince = (state: ProjectState, file: string): number => state.reviewed[file] ?? HOT_FILE_SEED_AT;

function rank(commits: Commit[], present: Set<string>, state: ProjectState): Ranked[] {
  const by = new Map<string, Ranked>();
  for (const commit of commits) {
    for (const file of commit.files) {
      if (!present.has(file)) continue;
      const entry = by.get(file) ?? { file, commits: 0, fixes: 0 };
      entry.commits++;
      if (countsAsFix(commit, fixesSince(state, file))) entry.fixes++;
      by.set(file, entry);
    }
  }
  return [...by.values()].sort((a, b) => b.fixes - a.fixes || b.commits - a.commits || a.file.localeCompare(b.file));
}

/** An open card covers a file it was filed for, or (any other card) one whose path its text names. */
function covered(cards: Card[], project: HotFileProject, file: string): boolean {
  const named = new RegExp(`(^|[^\\w.-])${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/-])`);
  return cards.some((card) => {
    if (card.status === 'done' || (card.project && card.project !== project)) return false;
    if (card.hotFile) return card.hotFile.file === file;
    const c = card as { title?: string; description?: string; brief?: string };
    return named.test([c.title, c.description, c.brief].filter(Boolean).join('\n'));
  });
}

const stampOf = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
};
const cardIdFor = (slot: number, file: string): string => `hot-file-${stampOf(slot)}-${file.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

function reviewCard(deps: HotFileReviewDeps, repo: HotFileReviewDeps['repos'][number], pick: Pick, commits: Commit[], since: number): HiveTask {
  const touching = commits.filter((c) => c.files.includes(pick.file));
  const fixes = touching.filter((c) => countsAsFix(c, since));
  const partners = new Map<string, number>();
  for (const commit of touching) for (const f of commit.files) if (f !== pick.file) partners.set(f, (partners.get(f) ?? 0) + 1);
  const together = [...partners].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, CARD_PARTNERS_SHOWN);
  const description = [
    `Read-only review of ${pick.file} at ${repo.ref} in ${repo.path}. The weekly hot file check picked it: ${fixes.length} fix commits since its last review.`,
    '',
    'Report, in this order:',
    '1. The shared cause of the repeat fixes (often one fact worked out in several places).',
    '2. The smallest change that removes it.',
    '3. Which of the past fixes below it would have prevented.',
    '4. Whether a split is worth it, and into what.',
    '5. Any live bug, with file:line.',
    '',
    'Change nothing: no edits, no commits. Put the full report in the brief you finish the card with and a short summary. Refactor and split suggestions are for Lime to decide; a confirmed live bug can become a bug card.',
    '',
    'Fix commits (newest first):',
    ...fixes.slice(0, CARD_FIXES_SHOWN).map((c) => `- ${c.hash} ${c.subject}`),
    ...(fixes.length > CARD_FIXES_SHOWN ? [`- and ${fixes.length - CARD_FIXES_SHOWN} more`] : []),
    '',
    'Files that change with it (shared commits):',
    ...together.map(([f, n]) => `- ${f} (${n})`)
  ].join('\n');
  return {
    id: pick.cardId, title: `Hot file review: ${pick.file}`, description, project: repo.project, assignment: 'pool', status: 'todo',
    priority: 'low', difficulty: 'normal', kind: 'research', tests: false, merge: false, hotFile: { file: pick.file },
    dependsOn: [], createdAt: new Date(deps.now()).toISOString()
  } as HiveTask;
}

async function runProject(deps: HotFileReviewDeps, state: State, settings: HotFileReviewSettings, repo: HotFileReviewDeps['repos'][number], slot: number): Promise<void> {
  const { project } = repo;
  const mine = (state.projects[project] ??= freshProject(project));
  if (mine.lastSlot !== undefined && slot - mine.lastSlot < MIN_SLOT_GAP_MS) return;

  const save = (): boolean => {
    try {
      deps.fs.write(deps.statePath, JSON.stringify(state, null, 1));
      return true;
    } catch (e) {
      deps.log({ kind: 'hot-file-state-write-failed', project, error: messageOf(e) });
      return false;
    }
  };
  /** One Boss inform per project and slot, across retries and restarts. */
  const tellFailure = (why: string): void => {
    deps.log({ kind: 'hot-file-failed', project, error: why });
    const key = `${deps.statePath}:${project}:${slot}`;
    if (mine.failSlot === slot || toldHere.has(key)) return;
    toldHere.add(key);
    mine.failSlot = slot;
    deps.informBoss(`Hot file check failed for ${project}`, `${why}\nCamp retries every hour.`);
  };

  const history = await readHistory(deps, repo, settings.lookbackMonths);
  if (typeof history === 'string') {
    tellFailure(history);
    save();
    return;
  }
  // Read after the git await, so nothing below works from a stale ledger.
  const ledger = deps.hive.tasks() as { tasks?: Card[] } | undefined;
  if (!Array.isArray(ledger?.tasks)) return tellFailure('the task ledger could not be read');
  const cards = ledger.tasks;
  const live = (id: string): Card | undefined => (deps.hive.tasks() as { tasks: Card[] }).tasks.find((c) => c.id === id);
  const lookup = (id: string): Card | undefined => live(id) ?? (deps.hive.archivedCard(id) as Card | undefined);

  // A review counts only when its worker reported: a card closed or deleted unworked leaves the file unstamped.
  const settle = (): void => {
    for (const [file, filed] of Object.entries(mine.filed)) {
      const open = live(filed.cardId);
      const card = open ?? (deps.hive.archivedCard(filed.cardId) as Card | undefined);
      if (card?.hotFile?.file === file && card.hotFile.reportedAt) mine.reviewed[file] = filed.at;
      else if (card?.hotFile?.file === file && card.status !== 'done') continue;
      delete mine.filed[file];
    }
  };
  settle();

  const plan = mine.plan;
  const retry = plan?.slot === slot;
  if (plan && !retry) {
    for (const p of plan.picks) if (lookup(p.cardId)?.hotFile?.file === p.file) mine.filed[p.file] = { cardId: p.cardId, at: plan.at };
    delete mine.plan;
    settle();
  }

  mine.ranking = rank(history.commits, history.present, mine);
  const restMs = settings.restWeeks * DAYS_PER_WEEK * DAY_MS;
  const picks: Pick[] = retry && plan
    ? plan.picks
    : mine.ranking
      .filter((r) => r.fixes >= settings.minFixCommits
        && !(mine.reviewed[r.file] !== undefined && deps.now() - mine.reviewed[r.file] < restMs)
        && !covered(cards, project, r.file))
      .slice(0, settings.perProject)
      .map((r) => ({ file: r.file, cardId: cardIdFor(slot, r.file) }));

  let complete = true;
  if (picks.length) {
    const at = retry && plan ? plan.at : deps.now();
    mine.plan = { slot, at, picks };
    if (!save()) return tellFailure('the state file could not be written, so no card was filed');
    for (const pick of picks) {
      const existing = lookup(pick.cardId);
      if (existing) {
        if (existing.hotFile?.file === pick.file) mine.filed[pick.file] ??= { cardId: pick.cardId, at };
        else deps.informBoss(`Hot file check: card id ${pick.cardId} is taken`, `No review filed for ${pick.file} (${project}); another card holds the id.`);
        continue;
      }
      if (retry && covered(cards, project, pick.file)) continue;
      let refusal = '';
      const added = deps.hive.addTask(reviewCard(deps, repo, pick, history.commits, fixesSince(mine, pick.file)), (why) => { refusal = why; });
      // addTask also answers true when it only queued the write (archive hold), so look for the card.
      if (added && live(pick.cardId)) mine.filed[pick.file] = { cardId: pick.cardId, at };
      else {
        complete = false;
        tellFailure(`card ${pick.cardId} was not added: ${refusal || 'it is not on the ledger yet'}`);
      }
    }
  }
  if (complete) {
    delete mine.plan;
    mine.lastSlot = slot;
  }
  save();
}

export async function runHotFileReview(deps: HotFileReviewDeps): Promise<void> {
  const settings = normalizeHotFileReview(deps.settings);
  if (!settings.enabled) return;
  // The last due slot, however long ago: a week Camp was closed runs once at the next start.
  const slot = previousWeeklyFireMs({ days: [settings.day], minute: SLOT_MINUTE }, deps.now());
  if (slot === null) return;
  const state = loadState(deps);
  if (!state) return;
  for (const repo of deps.repos) {
    try {
      await runProject(deps, state, settings, repo, slot);
    } catch (e) {
      deps.log({ kind: 'hot-file-failed', project: repo.project, error: messageOf(e) });
    }
  }
}
