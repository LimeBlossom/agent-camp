import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { hiveRootOf, IDENTITIES_FILE, idsInRename, logRename, tellBoss, type RenamePlaces } from './agentRenameFiles';
import { readText, replaceFile } from './agentRenameRules';

// The names, ids and characters Camp last wrote. A change from anywhere else (a script the hook guard could not read) is put
// back from this copy. Camp's own writers note a new value here before they write it.

type Store = 'registry' | 'roster';
type Identity = { name?: string; character?: string };
type Known = Identity & { next?: Identity };
type Copy = Record<Store, Record<string, Known>>;
type Row = Record<string, any>;
interface Seat { id: string; row: Row; rename: (id: string) => void }

const FIELDS: Record<Store, readonly (keyof Identity)[]> = { registry: ['name'], roster: ['name', 'character'] };
const ROSTER_LISTS = ['agents', 'archived', 'restorable'] as const;
const storeFile = (hiveRoot: string, s: Store): string => (s === 'registry' ? join(hiveRoot, 'registry.json') : join(hiveRoot, '..', 'roster.json'));

/** The agent rows of a parsed registry or roster, each with a way to give the row another id. */
export function seats(value: any, s: Store): Seat[] {
  if (s === 'registry') {
    const agents = (value?.agents ?? {}) as Record<string, Row>;
    return Object.entries(agents).filter(([, row]) => row && typeof row === 'object').map(([id, row]) => ({
      id, row, rename: (to) => { value.agents = Object.fromEntries(Object.entries(value.agents as Record<string, Row>).map(([k, r]) => (k === id ? [to, { ...r, id: to }] : [k, r]))); }
    }));
  }
  return ROSTER_LISTS.flatMap((list) => (Array.isArray(value?.[list]) ? (value[list] as Row[]) : []))
    .filter((row) => row && typeof row.id === 'string').map((row) => ({ id: row.id as string, row, rename: (to) => { row.id = to; } }));
}

const identityOf = (row: Row, s: Store): Identity => Object.fromEntries(FIELDS[s].filter((k) => typeof row[k] === 'string').map((k) => [k, row[k]]));
const same = (a: Identity | undefined, b: Identity, s: Store): boolean => !!a && FIELDS[s].every((k) => a[k] === b[k]);

function readCopy(hiveRoot: string): Copy {
  try {
    const v = JSON.parse(readText(join(hiveRoot, IDENTITIES_FILE)) ?? '{}') as Partial<Copy>;
    return { registry: v.registry ?? {}, roster: v.roster ?? {} };
  } catch { return { registry: {}, roster: {} }; } // a broken copy starts over from the files
}
const writeCopy = (hiveRoot: string, copy: Copy): void => replaceFile(join(hiveRoot, IDENTITIES_FILE), JSON.stringify(copy, null, 2) + '\n');

/** Called by Camp's own writers before they change a name or character, so the change is not put back. */
export function noteIdentities(hiveRoot: string, s: Store, rows: readonly { id: string; name?: unknown; character?: unknown }[]): void {
  try {
    if (!rows.length || !existsSync(join(hiveRoot, IDENTITIES_FILE))) return; // no copy yet: the first look records what it finds
    const copy = readCopy(hiveRoot);
    let changed = false;
    for (const row of rows) {
      const known = copy[s][row.id];
      const next = identityOf(row, s);
      if (!known || same(known, next, s) || same(known.next, next, s)) continue;
      known.next = next;
      changed = true;
    }
    if (changed) writeCopy(hiveRoot, copy);
  } catch (e) { logRename(hiveRoot, { step: 'identities', error: String(e) }); }
}

/** Notes the rows of a roster about to be written whose identity differs from the file's. A row that agrees with the file is
 *  not noted: the window may have read an outside change from it. */
export function noteRosterWrite(home: string, before: unknown, after: unknown): void {
  const was = new Map(seats(before, 'roster').map((x) => [x.id, identityOf(x.row, 'roster')]));
  noteIdentities(join(home, 'hive'), 'roster', seats(after, 'roster').filter((x) => was.has(x.id) && !same(was.get(x.id), identityOf(x.row, 'roster'), 'roster')).map((x) => ({ ...x.row, id: x.id })));
}

/** Compares the registry and roster with the copy, puts outside identity changes back and tells the Boss once per change. */
export function observeIdentities(places: Pick<RenamePlaces, 'harnessHome'>): void {
  const root = hiveRootOf(places as RenamePlaces);
  const busy = idsInRename(root);
  if (busy === null) return; // which ids are being moved is unknown
  const copy = readCopy(root);
  const was = JSON.stringify(copy);
  const undone: string[] = [];
  for (const s of ['registry', 'roster'] as const) {
    const file = storeFile(root, s);
    const text = readText(file);
    let value: any;
    try { value = JSON.parse(text ?? ''); } catch { continue; }
    const changes = observeStore(root, s, value, copy[s], busy);
    if (!changes.length) continue;
    replaceFile(file, JSON.stringify(value, null, 2), text as string);
    undone.push(...changes.map((c) => `${basename(file)}: ${c}`));
  }
  if (JSON.stringify(copy) !== was || !existsSync(join(root, IDENTITIES_FILE))) writeCopy(root, copy);
  if (!undone.length) return;
  logRename(root, { identities: undone });
  tellBoss(root, `identities ${undone.join('\n')}`, 'An outside change of an agent\'s name, id or character was put back',
    `${undone.map((u) => `- ${u}`).join('\n')}\n\nOnly a rename changes these: hive-rename-agent <id> "<name>" [--character <c>], done at the next start.`);
}

function observeStore(root: string, s: Store, value: any, known: Record<string, Known>, busy: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const present = new Set(seats(value, s).map((x) => x.id));
  // An id edited by hand: a known agent is gone and an id without an agent folder has its name. A hire makes its folder first.
  for (const [id, k] of Object.entries(known)) {
    if (present.has(id) || busy.has(id) || !existsSync(join(root, 'agents', id))) continue;
    const swapped = seats(value, s).filter((x) => !known[x.id] && !busy.has(x.id) && !existsSync(join(root, 'agents', x.id)) && same(k, identityOf(x.row, s), s));
    if (swapped.length !== 1) continue;
    swapped[0].rename(id);
    present.add(id);
    out.push(`${id} had its id changed to ${swapped[0].id}`);
  }
  for (const { id, row } of seats(value, s)) {
    if (busy.has(id)) continue;
    const now = identityOf(row, s);
    const k = known[id];
    if (!k) { known[id] = now; continue; }
    if (same(k, now, s)) continue;
    if (same(k.next, now, s)) { known[id] = now; continue; }
    for (const field of FIELDS[s]) {
      if (k[field] === row[field] || (k[field] === undefined && typeof row[field] !== 'string')) continue;
      out.push(`${id} had its ${field} changed from ${k[field] ?? 'none'} to ${String(row[field] ?? 'none')}`);
      if (k[field] === undefined) delete row[field]; else row[field] = k[field];
    }
  }
  for (const id of Object.keys(known)) if (!present.has(id) && !busy.has(id)) delete known[id];
  return out;
}
