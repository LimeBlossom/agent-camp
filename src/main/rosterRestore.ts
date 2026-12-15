/**
 * Card 4801: the roster row an unarchived agent returns on. An agent the registry
 * holds but no roster list does (it left `restorable` without landing in
 * `archived`) used to be archived again by the next roster-write sync, because
 * nothing put it back on the floor. This rebuilds its row from the newest roster
 * backup that still held it, with the registry's identity on top.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { rosterBackupDir } from './roster';

/** Backups read, newest first, before giving up on finding the agent's last row. */
export const ROSTER_BACKUP_SCAN_LIMIT = 400;

type Row = Record<string, unknown>;

/** The registry fields an unarchived row takes over from its last roster row. */
export interface RegistryIdentity {
  id: string;
  name?: string;
  role?: string;
  cwd?: string;
  provider?: string;
  command?: string;
}

const rowIn = (list: unknown, id: string): Row | null => {
  if (!Array.isArray(list)) return null;
  const hit = list.find((r) => !!r && typeof r === 'object' && (r as Row).id === id);
  return (hit as Row | undefined) ?? null;
};

/** The agent's row in the newest roster backup that has one (agents, restorable, then archived), or null. */
export function lastRosterRow(home: string, id: string): Row | null {
  let names: string[];
  try {
    names = readdirSync(rosterBackupDir(home)).filter((n) => n.endsWith('.json')).sort().reverse();
  } catch {
    return null;
  }
  for (const name of names.slice(0, ROSTER_BACKUP_SCAN_LIMIT)) {
    try {
      const snap = JSON.parse(readFileSync(join(rosterBackupDir(home), name), 'utf8')) as Row;
      const hit = rowIn(snap.agents, id) ?? rowIn(snap.restorable, id) ?? rowIn(snap.archived, id);
      if (hit) return hit;
    } catch { /* unreadable backup: try the next */ }
  }
  return null;
}

/** A dormant `restorable` row for `id`: the last row's look, the registry's identity, no live session.
 *  An empty character or accent is resolved by the renderer through the active cast. */
export function unarchivedRosterRow(id: string, reg: RegistryIdentity | undefined, last: Row | null): Row {
  const base: Row = { ...(last ?? {}) };
  delete base.ptyId;
  delete base.carrying;
  delete base.currentStation;
  const name = reg?.name || (typeof base.name === 'string' ? base.name : '') || id;
  // A backup command belongs to the backup's provider: after a provider change it would launch the wrong CLI.
  const providerChanged = !!reg?.provider && base.provider !== undefined && base.provider !== reg.provider;
  if (providerChanged) delete base.command;
  const cwd = reg?.cwd ?? (typeof base.cwd === 'string' ? base.cwd : '');
  return {
    character: '',
    accent: '',
    project: cwd.split(/[\\/]/).filter(Boolean).pop() || 'hive',
    tmuxTarget: '',
    ...base,
    id,
    name,
    description: reg?.role ?? base.description ?? '',
    cwd,
    ...(reg?.provider ? { provider: reg.provider } : {}),
    ...(reg?.command && (base.command === undefined || providerChanged) ? { command: reg.command } : {}),
    archived: false,
    status: 'idle',
    action: 'reopening',
    progress: 0
  };
}
