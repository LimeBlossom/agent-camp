import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { agentStamp } from './agentTime';
import { currentAgentId, readRenameRecord } from './agentRenames';
import { IdRule, readText, replaceFile, type Edit, type Swap } from './agentRenameRules';
import type { SweepPlaces } from './oldValueSweep';

// The files a rename keeps for itself: the request, the journal, and the Boss's mail about them.

export type RenamePlaces = SweepPlaces;
export interface RenameRequest { request: string; id: string; newId: string; name: string; character?: string; at: string }
export interface Move { step: string; place: string; from: string; to: string }
/** What a file held before the rename changed it: only the replaced strings, never the rest of the file. */
export interface FileChange { before: string; after: string; inverse: Edit[] }
export interface Journal {
  request: string; oldId: string; newId: string;
  name: Swap; character: Swap | null;
  phase: 'applying' | 'undoing' | 'moved';
  sweep?: 'due';
  /** Ids left behind and not yet reported to the Boss, this rename's own and those it took over. */
  ids: string[];
  moves: Move[];
  files: Record<string, FileChange>;
  /** The rename record's entries before this rename. */
  record: Record<string, string | null>;
  sideDone: string[];
  error?: string;
  /** The text of the journal this one was written over, put back when this rename is undone. */
  previous: string | null;
}

export const QUEUE_DIR = 'agent-rename-queue';
export const JOURNAL_DIR = 'agent-rename-journal';
/** The names, ids and characters Camp last wrote (agentIdentities.ts). */
export const IDENTITIES_FILE = 'agent-identities.json';

export const hiveRootOf = (p: Pick<RenamePlaces, 'harnessHome'>): string => join(p.harnessHome, 'hive');
export const requestFile = (hiveRoot: string, id: string): string => join(hiveRoot, QUEUE_DIR, `${id}.json`);

export interface Entry<T> { file: string; id: string; value: T | null }
/** Every request or journal in its folder; value is null for a file that cannot be read. */
function entries<T>(dir: string, valid: (v: T) => boolean): Entry<T>[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort().map((n) => {
    const file = join(dir, n);
    let value: T | null = null;
    try { const v = JSON.parse(readFileSync(file, 'utf8')) as T; if (v && valid(v)) value = v; } catch { /* reported as unreadable */ }
    return { file, id: basename(n, '.json'), value };
  });
}
export const readRequests = (hiveRoot: string): Entry<RenameRequest>[] =>
  entries<RenameRequest>(join(hiveRoot, QUEUE_DIR), (r) => [r.request, r.id, r.newId, r.name].every((x) => typeof x === 'string'));
export const readJournals = (hiveRoot: string): Entry<Journal>[] =>
  entries<Journal>(join(hiveRoot, JOURNAL_DIR), (j) => typeof j.oldId === 'string' && typeof j.newId === 'string' && ['applying', 'undoing', 'moved'].includes(j.phase));

export function saveJournal(file: string, j: Journal): void {
  mkdirSync(dirname(file), { recursive: true });
  replaceFile(file, JSON.stringify(j, null, 2) + '\n');
}

/** Why the agent called `id` may not start, be archived or have its folders cleaned now, or null. */
export function renameHold(hiveRoot: string | null | undefined, id: string): string | null {
  if (!hiveRoot) return null;
  const now = currentAgentId(hiveRoot, id);
  if (now !== id) return `the agent with this id is ${now} now`;
  for (const e of [...readJournals(hiveRoot), ...readRequests(hiveRoot)]) {
    if (!e.value) {
      if (id === e.id || id === currentAgentId(hiveRoot, e.id)) return `its rename file ${e.file} cannot be read`;
    } else if ('phase' in e.value && e.value.phase !== 'moved' && (id === e.value.oldId || id === e.value.newId)) {
      return `its rename from ${e.value.oldId} to ${e.value.newId} is unfinished (${e.value.phase}); Camp finishes it at its next start`;
    }
  }
  return null;
}

/** Ids no other part of Camp may act on: both ids of every rename that is applying or undoing. Null when a file cannot be read. */
export function idsInRename(hiveRoot: string): Set<string> | null {
  const journals = readJournals(hiveRoot);
  if ([...journals, ...readRequests(hiveRoot)].some((e) => !e.value)) return null;
  return new Set(journals.flatMap((e) => (e.value && e.value.phase !== 'moved' ? [e.value.oldId, e.value.newId] : [])));
}

const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };

/** The folders whose children are named by agent id, in every spelling a record may hold: as given, resolved, and through a
 *  link that stands beside the resolved hive or scratch folder (the scratch folder is linked next to HarnessAgents). */
export function idRoots(p: RenamePlaces): string[] {
  const agents = join(hiveRootOf(p), 'agents');
  const scratch = real(p.scratchRoot);
  const linked = [dirname(real(p.harnessHome)), dirname(p.harnessHome)].map((d) => join(d, basename(p.scratchRoot))).filter((s) => existsSync(s) && real(s) === scratch);
  return [...new Set([agents, real(agents), p.scratchRoot, scratch, ...linked])];
}
export const idRule = (p: RenamePlaces, from: string, to: string): IdRule => new IdRule({ from, to }, idRoots(p));

export function logRename(hiveRoot: string, row: Record<string, unknown>): void {
  try { appendFileSync(join(hiveRoot, 'log.jsonl'), JSON.stringify({ ts: Date.now(), kind: 'agent-rename', ...row }) + '\n'); } catch { /* the log is a side record */ }
}

const MAIL_KEY_CHARS = 16;

/** One mail to the Boss per `key`: its file name comes from the key, so saying the same thing again at a later start sends nothing. */
export function tellBoss(hiveRoot: string, key: string, subject: string, body: string): void {
  try {
    const registry = JSON.parse(readText(join(hiveRoot, 'registry.json')) ?? '{}') as { godId?: string };
    const to = registry.godId ?? 'god';
    const inbox = join(hiveRoot, 'agents', to, 'inbox');
    const id = `agent-rename-${createHash('sha256').update(key).digest('hex').slice(0, MAIL_KEY_CHARS)}`;
    if ([inbox, join(inbox, '.done')].some((d) => existsSync(join(d, `${id}.json`)))) return;
    const created = new Date().toISOString();
    mkdirSync(inbox, { recursive: true });
    replaceFile(join(inbox, `${id}.json`), JSON.stringify({ id, conversation: id, in_reply_to: null, from: 'harness', to, act: 'inform', subject, body, hops: 0,
      requires_reply: false, needs_human: false, created_at: created, created_local: agentStamp(created) }, null, 2));
  } catch (e) { logRename(hiveRoot, { step: 'mail', error: String(e) }); }
}

/** True when the rename record already holds this request. */
export function requestDone(hiveRoot: string, request: string): boolean {
  return readRenameRecord(hiveRoot).renames.some((r) => r.request === request);
}
