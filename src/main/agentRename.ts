import { spawn } from './childProcess';
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { currentAgentId, readRenameRecord, RENAMES_FILE } from './agentRenames';
import {
  hiveRootOf, idRule, JOURNAL_DIR, logRename, readJournals, readRequests, requestDone, saveJournal, tellBoss,
  type Entry, type Journal, type RenamePlaces, type RenameRequest
} from './agentRenameFiles';
import { characterOf, rosterRows, type Ask } from './agentRenameRequest';
import { renamedId } from '../shared/agentRenameId';
import { replayAuthor } from '../shared/settleHandoff';
import { mayEnter, readText, replaceFile, sha256 } from './agentRenameRules';
import { MUST_STEPS, planMoves, SIDE_STEPS, UNDO_STEPS, type Step, type StepContext } from './agentRenameSteps';
import { NOTHING_FOUND, sweepOldValues, type SweepMatch, type SweepResult } from './oldValueSweep';
import { readProcBytes, settle } from './procEnviron';
import { HOLD_IDLE_DAYS } from './scratchReclaim';
import { campRepo, hiveScratchRoot } from './workspacePaths';

// Renaming an agent moves its id, its folders and every live record of it (docs/design/rename-agent-moves-everything.md).
// A rename is asked for while Camp runs and done at its next start, before anything has read a store. It ends fully done
// or fully undone. No electron import: the hive-rename-agent script and the sweep run this as plain node.

export { renameHold } from './agentRenameFiles';
export { requestAgentRename } from './agentRenameRequest';
export { renamedId };
export type { RenamePlaces } from './agentRenameFiles';

export type RenameOutcome = 'renamed' | 'undone' | 'waiting' | 'dropped' | 'held';
export interface RenameResult { oldId: string; newId: string; result: RenameOutcome; reason?: string }
export interface StepEvent { name: string; kind: 'must' | 'side'; undo: boolean }
export interface RenameHooks { beforeStep?: (s: StepEvent) => void; afterStep?: (s: StepEvent) => void }
type Row = Record<string, any>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const readJson = (file: string): any => JSON.parse(readText(file) ?? 'null');

export function renamePlaces(harnessHome: string, userData: string): RenamePlaces {
  return { harnessHome, home: homedir(), userData, scratchRoot: hiveScratchRoot(), campRepo: campRepo(join(harnessHome, 'hive')) };
}

const MERGE_FIELDS = ['review', 'mergeWait', 'limeApproval', 'reviewPassed', 'branchHeldWait', 'branchRelease'];

/** Why the rename may not run: `never` drops the request, `busy` keeps it for a later start. */
function checks(places: RenamePlaces, r: Ask & { newId: string }): { never: string[]; busy: string[] } {
  const root = hiveRootOf(places);
  const never: string[] = [];
  const busy: string[] = [];
  const agents = (readJson(join(root, 'registry.json'))?.agents ?? {}) as Record<string, Row>;
  const agent = agents[r.id];
  if (!agent) return { never: [`${r.id} is not in the registry`], busy };
  if (agent.archived === true) never.push(`${r.id} is archived`);
  const roster = readJson(join(places.harnessHome, 'roster.json'));
  const rows = rosterRows(roster);
  if (r.character && !rows.some((x) => x?.id === r.id && typeof x.character === 'string')) never.push(`${r.id} has no roster row with a character`);
  if (r.newId !== r.id) {
    if (agents[r.newId] || rows.some((x) => x?.id === r.newId)) never.push(`${r.newId} is another agent already`);
    const record = readRenameRecord(root).ids;
    if (Object.hasOwn(record, r.newId) && record[r.newId] !== r.id) never.push(`${r.newId} is an old id of ${record[r.newId]}`);
    const longer = Object.keys(agents).filter((id) => id.startsWith(`${r.id}-`));
    if (longer.length) never.push(`${longer.join(', ')} starts with ${r.id}-, so their transcript folders cannot be told apart`);
    for (const m of planMoves(places, r.id, r.newId)) {
      if (existsSync(m.to)) never.push(`${m.to} exists already`);
      // The source as it is, a link included; its new place by the folder the parent resolves to.
      if (lstatSync(m.from).dev !== statSync(dirname(m.to)).dev) never.push(`${m.from} is on another drive than ${dirname(m.to)}`);
    }
  }
  const cards = ((readJson(join(root, 'tasks.json'))?.tasks ?? []) as Row[]).filter((t) => t.status !== 'done' && MERGE_FIELDS.some((k) => t[k]) && currentAgentId(root, replayAuthor(t)) === r.id);
  if (cards.length) never.push(`its card ${cards.map((t) => t.id).join(', ')} is in review or merge`);

  const queued = roster?.queues?.[r.id];
  if (Array.isArray(queued) && queued.length) busy.push('work waits in its queue');
  if (existsSync(join(root, 'wake-requests', `${r.id}.json`))) busy.push('a wake request waits for it');
  const spawns = join(root, 'spawn-requests');
  for (const n of existsSync(spawns) ? readdirSync(spawns) : []) {
    if (n.endsWith('.json') && (readText(join(spawns, n)) ?? '').includes(JSON.stringify(r.id))) busy.push(`spawn request ${n} waits for it`);
  }
  const pids = livePids(root, r.id);
  if (pids.length) busy.push(`its session is still running (process ${pids.join(', ')})`);
  return { never, busy };
}

/** Field 22 of /proc/<pid>/stat, counted from the state after the command name. */
const START_FIELD = 19;
function startOf(pid: number): number | null {
  try { const s = readFileSync(`/proc/${pid}/stat`, 'utf8'); return Number(s.slice(s.lastIndexOf(')') + 2).split(' ')[START_FIELD]); } catch { return null; }
}

/** Processes of the agent: its recorded sessions that still run, and any process started with its AGENT_ID. */
function livePids(root: string, id: string): number[] {
  const found = new Set<number>();
  const sessions = readJson(join(root, 'agent-sessions.json'));
  for (const s of Array.isArray(sessions) ? (sessions as Row[]) : []) if (s?.agent === id && typeof s.pid === 'number' && startOf(s.pid) === s.start) found.add(s.pid);
  let pids: number[] = [];
  try { pids = readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number); } catch { /* no /proc: the session file decides */ }
  const mark = Buffer.from(`\0AGENT_ID=${id}\0`);
  const unread = settle(pids, (pid) => {
    const env = readProcBytes(pid);
    if (env === 'unsettled') return false;
    if (env !== 'gone' && Buffer.concat([Buffer.from('\0'), env, Buffer.from('\0')]).includes(mark)) found.add(pid);
    return true;
  });
  if (unread.length) throw new Error(`process ${unread.join(', ')} could not be read`);
  return [...found];
}

/** The folder names the request and journal say, in the direction of the run. */
function contextOf(places: RenamePlaces, j: Journal, journalFile: string, undo: boolean, dry = false): StepContext {
  const swap = <T extends { from: string; to: string }>(s: T): { from: string; to: string } => (undo ? { from: s.to, to: s.from } : { from: s.from, to: s.to });
  const ids = swap({ from: j.oldId, to: j.newId });
  return { places, j, journalFile, undo, dry, rule: idRule(places, ids.from, ids.to), name: swap(j.name), character: j.character && swap(j.character) };
}

class Runner {
  readonly results: RenameResult[] = [];
  private readonly root: string;
  constructor(private readonly places: RenamePlaces, private readonly hooks: RenameHooks) { this.root = hiveRootOf(places); }

  private report(j: { oldId: string; newId: string }, result: RenameOutcome, reason?: string): void {
    this.results.push({ oldId: j.oldId, newId: j.newId, result, ...(reason ? { reason } : {}) });
    logRename(this.root, { oldId: j.oldId, newId: j.newId, result, ...(reason ? { reason } : {}) });
  }

  /** One step between its hooks. A failure comes back as its text; a throw from afterStep is the process stopping and goes through. */
  private step(s: Pick<Step, 'name' | 'kind'>, undo: boolean, work: () => void): string | null {
    const event = { name: s.name, kind: s.kind, undo };
    try { this.hooks.beforeStep?.(event); work(); } catch (e) { return `${s.name}: ${errorText(e)}`; }
    this.hooks.afterStep?.(event);
    return null;
  }

  run(): RenameResult[] {
    const journals = readJournals(this.root);
    const requests = readRequests(this.root);
    const unreadable = [...journals, ...requests].filter((e) => !e.value);
    for (const e of unreadable) {
      tellBoss(this.root, `unreadable ${e.file} ${sha256(readText(e.file) ?? '')}`, `Agent renames are stopped: ${basename(e.file)} cannot be read`,
        `${e.file} is not a readable rename file, so no rename runs and ${e.id} may not start. Camp itself runs. Repair or remove the file; the next start goes on.`);
    }
    if (unreadable.length) return this.results;
    for (const e of journals) this.finish(e.file, e.value as Journal);
    for (const e of requests) this.request(e as Entry<RenameRequest> & { value: RenameRequest });
    return this.results;
  }

  private request(e: { file: string; value: RenameRequest }): void {
    const r = e.value;
    const ids = { oldId: r.id, newId: r.newId };
    if (!existsSync(e.file)) return; // the journal that holds it has just been finished
    const open = readJournals(this.root).find((x) => x.value && (x.value.phase === 'moved' ? x.value.newId === r.id : [x.value.oldId, x.value.newId].includes(r.id)));
    if (requestDone(this.root, r.request) || open?.value?.request === r.request) { rmSync(e.file, { force: true }); return; }
    if (open?.value && (open.value.phase !== 'moved' || sidesLeft(open.value).length)) { this.report(ids, 'waiting', 'its earlier rename is not finished'); return; }
    let found: ReturnType<typeof checks>;
    try { found = checks(this.places, r); } catch (err) { found = { never: [], busy: [errorText(err)] }; }
    if (found.never.length) {
      const why = found.never.join('; ');
      tellBoss(this.root, `dropped ${r.request}`, `Rename of ${r.id} to ${r.name} was dropped`, `Nothing was changed. ${why}. Ask again with hive-rename-agent once that is settled.`);
      rmSync(e.file, { force: true });
      this.report(ids, 'dropped', why);
      return;
    }
    if (found.busy.length) { this.wait(r, found.busy.join('; ')); return; }

    const agent = readJson(join(this.root, 'registry.json')).agents[r.id] as Row;
    const before = open?.value ?? null;
    const j: Journal = {
      request: r.request, oldId: r.id, newId: r.newId, name: { from: String(agent.name ?? ''), to: r.name },
      character: r.character ? { from: characterOf(this.places, r.id) ?? '', to: r.character } : null,
      phase: 'applying', ids: [...new Set([...(before?.ids ?? []), r.id])].filter((id) => id !== r.newId),
      moves: planMoves(this.places, r.id, r.newId), files: {}, record: {}, sideDone: [], previous: open ? readText(open.file) : null
    };
    const file = open?.file ?? join(this.root, JOURNAL_DIR, `${r.id}.json`);
    const failed = this.step({ name: 'journal', kind: 'must' }, false, () => saveJournal(file, j));
    if (failed) { this.wait(r, failed); return; }
    rmSync(e.file, { force: true });
    this.forward(file, j);
  }

  private wait(r: RenameRequest, why: string): void {
    tellBoss(this.root, `waiting ${r.request}`, `Rename of ${r.id} to ${r.name} waits`, `Nothing was changed: ${why}. Camp tries again at each start.`);
    this.report({ oldId: r.id, newId: r.newId }, 'waiting', why);
  }

  private finish(file: string, j: Journal): void {
    const asked = readRequests(this.root).find((e) => e.value?.request === j.request);
    if (asked) rmSync(asked.file, { force: true });
    if (j.phase === 'applying') this.forward(file, j);
    else if (j.phase === 'undoing') this.back(file, j);
    else this.sides(file, j);
  }

  private forward(file: string, j: Journal): void {
    const c = contextOf(this.places, j, file, false);
    for (const s of MUST_STEPS) {
      const failed = this.step(s, false, () => {
        s.run(c);
        // The journal says moved in the same step as the record, so an id is mapped only for a rename that stands.
        if (s.name === 'record') saveJournal(file, Object.assign(j, { phase: 'moved', sweep: 'due', files: {} }));
      });
      if (failed) {
        try { saveJournal(file, Object.assign(j, { phase: 'undoing', sweep: undefined, error: failed })); } catch { /* still applying on disk: the next start tries it again */ }
        this.back(file, j);
        return;
      }
    }
    this.report(j, 'renamed');
    this.sides(file, j);
  }

  private back(file: string, j: Journal): void {
    const why = j.error ?? 'it did not finish';
    const c = contextOf(this.places, j, file, true);
    for (const s of UNDO_STEPS) {
      const failed = this.step(s, true, () => { s.run(c); });
      if (!failed) continue;
      tellBoss(this.root, `undone ${j.request}`, `Rename of ${j.oldId} to ${j.newId} is stuck halfway`,
        `It failed (${why}) and could not be undone (${failed}). ${j.oldId} may not start until it is. Camp tries again at each start; ${file} holds the state.`);
      this.report(j, 'held', `${why}; undo: ${failed}`);
      return;
    }
    tellBoss(this.root, `undone ${j.request}`, `Rename of ${j.oldId} to ${j.newId} was undone`, `${j.oldId} is as it was before. The rename failed: ${why}.`);
    if (j.previous !== null) replaceFile(file, j.previous); else rmSync(file, { force: true });
    this.report(j, 'undone', why);
  }

  private sides(file: string, j: Journal): void {
    const left = sidesLeft(j);
    const c = contextOf(this.places, j, file, false);
    for (const s of left) {
      const failed = this.step(s, false, () => { s.run(c); });
      if (failed) logRename(this.root, { oldId: j.oldId, newId: j.newId, pending: failed }); else j.sideDone.push(s.name);
    }
    if (!left.length) return;
    if (!j.ids.length && !sidesLeft(j).length) rmSync(file, { force: true }); // only a name or character changed: no old id to search for
    else saveJournal(file, j);
  }
}

const sidesLeft = (j: Journal): (typeof SIDE_STEPS)[number][] => SIDE_STEPS.filter((s) => !j.sideDone.includes(s.name));

/** Finishes every open rename, then runs the waiting ones. Only at a start of Camp, before any store is read. */
export function runQueuedRenames(places: RenamePlaces, hooks: RenameHooks = {}): RenameResult[] {
  return new Runner(places, hooks).run();
}

/** The start entry of both start modes. A failure here never stops Camp; the journal is taken up again at the next start.
 *  `cli` is the built agentRenameCli.js: it searches for left-over old ids beside the running Camp, only when a rename is due one. */
export function applyQueuedRenames(harnessHome: string | null | undefined, userData: string, cli: string): void {
  if (!harnessHome) return;
  const root = join(harnessHome, 'hive');
  try { runQueuedRenames(renamePlaces(harnessHome, userData)); } catch (e) {
    console.error('[agent-rename]', e);
    logRename(root, { error: errorText(e) });
  }
  try {
    if (!sweepIsDue(root)) return;
    const child = spawn(process.execPath, [cli, harnessHome, userData, '--sweep'], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    child.on('error', (e) => logRename(root, { error: `sweep: ${errorText(e)}` }));
    child.on('exit', (code, signal) => { if (code !== 0) logRename(root, { error: `sweep ended with ${signal ?? code}; it runs again at the next start` }); });
    child.unref();
  } catch (e) { logRename(root, { error: `sweep: ${errorText(e)}` }); }
}

function sizeOf(path: string): { bytes: number; newestMs: number } {
  const s = lstatSync(path);
  const total = { bytes: s.isDirectory() ? 0 : s.size, newestMs: s.mtimeMs };
  if (s.isDirectory() && mayEnter(path)) {
    for (const n of readdirSync(path)) {
      const x = sizeOf(join(path, n));
      total.bytes += x.bytes;
      total.newestMs = Math.max(total.newestMs, x.newestMs);
    }
  }
  return total;
}

export interface RenamePlan {
  ok: boolean; newId: string; refusals: string[];
  moves: { from: string; to: string; bytes: number; place: string }[];
  stores: { place: string; name: string; rows: number }[];
  idleScratch: { path: string; bytes: number }[];
}
const DAY_MS = 86_400_000;

/** What a rename would do: its refusals, each folder with its size, and the rows each store would change. Writes nothing. */
export function dryRunAgentRename(places: RenamePlaces, ask: Ask): RenamePlan {
  const newId = renamedId(ask.id, ask.name.trim());
  const plan: RenamePlan = { ok: false, newId, refusals: [], moves: [], stores: [], idleScratch: [] };
  try {
    const found = checks(places, { ...ask, newId });
    plan.refusals = [...found.never, ...found.busy];
    const moves = planMoves(places, ask.id, newId);
    plan.moves = moves.map((m) => ({ from: m.from, to: m.to, bytes: sizeOf(m.from).bytes, place: m.place }));
    const name = String(readJson(join(hiveRootOf(places), 'registry.json'))?.agents?.[ask.id]?.name ?? '');
    const j: Journal = { request: '', oldId: ask.id, newId, name: { from: name, to: ask.name.trim() }, character: ask.character ? { from: characterOf(places, ask.id) ?? '', to: ask.character } : null,
      phase: 'applying', ids: [], moves, files: {}, record: {}, sideDone: [], previous: null };
    const c = contextOf(places, j, '', false, true);
    const folders = new Set(moves.map((m) => m.step));
    for (const s of [...MUST_STEPS, ...SIDE_STEPS]) if (!folders.has(s.name)) plan.stores.push({ place: s.place, name: s.name, rows: s.run(c) });
    const scratch = join(places.scratchRoot, ask.id);
    const cutoff = Date.now() - HOLD_IDLE_DAYS * DAY_MS;
    for (const n of existsSync(scratch) ? readdirSync(scratch) : []) {
      const size = sizeOf(join(scratch, n));
      if (size.newestMs < cutoff) plan.idleScratch.push({ path: join(scratch, n), bytes: size.bytes });
    }
  } catch (e) { plan.refusals.push(errorText(e)); }
  plan.ok = !plan.refusals.length;
  return plan;
}

export interface DueSweep extends SweepResult { file: string; request: string; ids: string[]; newId: string; name: string }

/** The match rule of a rename: a use the rename would have changed is live, any other mention is prose. */
function idMatches(places: RenamePlaces, ids: readonly string[]): SweepMatch {
  const rules = new Map(ids.map((id) => [id, idRule(places, id, `${id}\0`)]));
  return ({ text, value, kind }) => {
    const rule = rules.get(value);
    if (!rule) return null;
    const live = kind === 'name' ? text === value || rule.text(`/${text}`).length > 0
      : kind === 'text' ? rule.text(text).length > 0
        : rule.value(text, kind === 'link') !== text;
    return live ? 'live' : rule.mentions(text) ? 'prose' : null;
  };
}

/** Searches every live place for the ids of each finished rename that is not reported yet. Writes nothing. */
export function searchDueSweeps(places: RenamePlaces): DueSweep[] {
  return readJournals(hiveRootOf(places)).flatMap(({ file, value: j }) => {
    if (!j || j.phase !== 'moved' || j.sweep !== 'due' || !j.ids.length) return [];
    const found = sweepOldValues(places, { values: j.ids, matches: idMatches(places, j.ids) });
    // A store that waits for its retry still holds the old id by design; it is named once, as pending.
    const waiting = sidesLeft(j).flatMap((s) => s.files(places, j.newId).map((path) => ({ place: s.place, path })));
    const isWaiting = (path: string): boolean => waiting.some((w) => path === w.path || path.startsWith(`${w.path}#`) || path.startsWith(`${w.path}/`));
    return [{ file, request: j.request, ids: j.ids, newId: j.newId, name: j.name.to, ...found, pending: waiting, missed: found.missed.filter((x) => !isWaiting(x.path)) }];
  });
}

const LISTED = 40;
const listed = (items: { path: string; why?: string }[]): string =>
  items.slice(0, LISTED).map((x) => `- ${x.path}${x.why ? ` (${x.why})` : ''}`).join('\n') + (items.length > LISTED ? `\n- and ${items.length - LISTED} more` : '');

/** Puts a sweep's result on the rename's record and in the Boss's inbox. The journal goes once no store is pending. A result
 *  whose journal was replaced by a later rename is ignored: that rename searches for these ids again. */
/** True when the result that is on the record was mailed: it held a use, a waiting store or a place that failed. */
function wasMailed(sweep: unknown): boolean {
  const s = (sweep ?? {}) as { missed?: unknown[]; pending?: unknown[]; unsearched?: { failed?: true }[] };
  return Boolean(s.missed?.length || s.pending?.length || s.unsearched?.some((x) => x.failed));
}

export function storeSweepResult(places: RenamePlaces, r: DueSweep): void {
  const root = hiveRootOf(places);
  const j = readJournals(root).find((e) => e.file === r.file)?.value;
  if (!j || j.phase !== 'moved' || j.sweep !== 'due' || j.request !== r.request || j.ids.join() !== r.ids.join()) return;
  const record = readRenameRecord(root);
  const row = record.renames.find((x) => x.request === r.request);
  const failed = [...new Set(r.unsearched.filter((x) => x.failed).map((x) => x.place))];
  // Nothing to act on and nothing said before: the result is on the record alone. A result after one that was mailed closes it.
  const quiet = Boolean(row) && !r.missed.length && !r.pending.length && !failed.length && !wasMailed(row?.sweep);
  if (row) {
    row.sweep = { at: new Date().toISOString(), ids: r.ids, read: r.read, missed: r.missed, pending: r.pending, unsearched: r.unsearched, history: r.history.length };
    replaceFile(join(root, RENAMES_FILE), JSON.stringify(record, null, 2) + '\n');
  }
  const open = [...r.missed, ...r.pending].map((x) => x.path).sort();
  if (!quiet) tellBoss(root, `sweep ${r.ids.join()} ${r.newId} ${sha256(open.join('\n'))}`, `${r.ids.join(', ')} is now ${r.newId} (${r.name}): ${r.missed.length} missed, ${r.pending.length} pending`, [
    r.missed.length ? `Still using the old id:\n${listed(r.missed)}` : r.pending.length ? '' : NOTHING_FOUND,
    r.pending.length ? `Waiting for a locked store, retried at each start:\n${listed(r.pending)}` : '',
    failed.length ? `Could not be read, or did not finish: ${failed.join(', ')}` : '',
    row ? `Places read and the full list: ${join(root, RENAMES_FILE)}` : `Places read: ${r.read.join(', ') || 'none'}`
  ].filter(Boolean).join('\n\n'));
  logRename(root, { oldId: j.oldId, newId: j.newId, sweep: { missed: r.missed.length, pending: r.pending.length, history: r.history.length } });
  if (!r.pending.length) rmSync(r.file, { force: true });
}

export function runDueSweeps(places: RenamePlaces): void {
  for (const r of searchDueSweeps(places)) storeSweepResult(places, r);
}

/** True when a finished rename still has to be searched for: a start with none forks nothing. */
export const sweepIsDue = (hiveRoot: string): boolean => readJournals(hiveRoot).some((e) => e.value?.phase === 'moved' && e.value.sweep === 'due');
export { currentAgentId };
