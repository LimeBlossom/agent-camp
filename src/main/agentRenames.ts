import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// The record of renamed agents. History files (log.jsonl, cost-ledger.jsonl, notes) keep the id they were written with,
// so whatever reads an id or an agent path back from them asks here for the one in use now.

export const RENAMES_FILE = 'agent-renames.json';

/** One finished rename; the sweep's result is added when it has been reported. */
export interface RenameRow { request: string; from: string; to: string; name: string; at: string; sweep?: unknown }
/** `ids` maps every id an agent left behind straight to its current one, so a chain needs no walk and has no loop. */
export interface RenameRecord { ids: Record<string, string>; renames: RenameRow[] }

let cached: { key: string; ids: Record<string, string> } | null = null;

/** The record on disk; an absent file is an empty record, an unreadable one throws. */
export function readRenameRecord(hiveRoot: string): RenameRecord {
  let text: string;
  try { text = readFileSync(join(hiveRoot, RENAMES_FILE), 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ids: {}, renames: [] };
    throw e;
  }
  const v = JSON.parse(text) as Partial<RenameRecord>;
  return { ids: v.ids ?? {}, renames: v.renames ?? [] };
}

function idsNow(hiveRoot: string): Record<string, string> {
  const file = join(hiveRoot, RENAMES_FILE);
  try {
    const s = statSync(file);
    const key = `${file}:${s.ino}:${s.mtimeMs}:${s.size}`;
    if (cached?.key !== key) cached = { key, ids: readRenameRecord(hiveRoot).ids };
    return cached.ids;
  } catch { return {}; } // no agent was renamed, or the record cannot be read: every id stands as written
}

/** The id the agent called `id` has now; an id that was never renamed comes back as it is. */
export function currentAgentId(hiveRoot: string | null | undefined, id: string): string {
  if (!hiveRoot) return id;
  const ids = idsNow(hiveRoot);
  return Object.hasOwn(ids, id) ? ids[id] : id;
}

/** currentAgentId for one pass over a long ledger: the record is read once, not once per row. */
export function agentIdMapper(hiveRoot: string | null | undefined): (id: string) => string {
  const ids = hiveRoot ? idsNow(hiveRoot) : {};
  return (id) => (Object.hasOwn(ids, id) ? ids[id] : id);
}

/** Every id the agent called `id` now has had before. */
export function formerAgentIds(hiveRoot: string | null | undefined, id: string): string[] {
  if (!hiveRoot) return [];
  const ids = idsNow(hiveRoot);
  return Object.keys(ids).filter((old) => ids[old] === id);
}

/** A path cited before a rename, with the agent's folder as it is called now. */
export function currentAgentPath(hiveRoot: string | null | undefined, path: string): string {
  return path.split('/').map((part) => currentAgentId(hiveRoot, part)).join('/');
}
