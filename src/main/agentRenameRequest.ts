import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { renamedId, type QueuedRename } from '../shared/agentRenameId';
import { hiveRootOf, QUEUE_DIR, readJournals, readRequests, requestFile, type RenamePlaces, type RenameRequest } from './agentRenameFiles';
import { readText, replaceFile } from './agentRenameRules';

// Asking for a rename: one small file that the next start of Camp picks up (agentRename.ts). It loads no database, so the
// hive can import it.

export interface RenameAnswer { ok: boolean; queued: boolean; newId?: string; error?: string }
export type Ask = { id: string; name: string; character?: string };
type Row = Record<string, any>;

const readJson = (file: string): any => JSON.parse(readText(file) ?? 'null');
export const rosterRows = (roster: any): Row[] => ['agents', 'archived', 'restorable'].flatMap((k) => (Array.isArray(roster?.[k]) ? roster[k] : []));
export function characterOf(places: Pick<RenamePlaces, 'harnessHome'>, id: string): string | undefined {
  try { return rosterRows(readJson(join(places.harnessHome, 'roster.json'))).find((r) => r?.id === id)?.character; } catch { return undefined; }
}

/** Queues a rename for the next start or replaces the waiting one. The name the agent has takes a waiting rename to another
 *  name back; with none waiting it asks for the id that goes with that name (piplup-x called Prinplup becomes prinplup-x).
 *  Without a character the waiting one stays; the character the agent has takes it back. */
export function requestAgentRename(places: Pick<RenamePlaces, 'harnessHome'>, ask: Ask): RenameAnswer {
  const root = hiveRootOf(places);
  const name = ask.name.trim();
  const no = (error: string): RenameAnswer => ({ ok: false, queued: false, error });
  if (!name) return no('Name is required');
  if (ask.character !== undefined && !/^[a-z0-9_-]+$/i.test(ask.character)) return no('A character is one word of letters, digits, - and _');
  try {
    // While a rename is half done the registry may hold either id; its journal knows the agent by both.
    const open = readJournals(root).map((e) => e.value).find((j) => j && j.phase !== 'moved' && j.oldId === ask.id);
    const agent = readJson(join(root, 'registry.json'))?.agents?.[ask.id] as Row | undefined;
    if (!agent && !open) return no('Agent not found');
    const newId = renamedId(ask.id, name);
    const changed = ask.character !== undefined && ask.character !== characterOf(places, ask.id) ? ask.character : undefined;
    const waiting = queuedRename(root, ask.id);
    const file = requestFile(root, ask.id);
    if (changed === undefined && (agent?.name ?? open?.name.from) === name) {
      if (newId === ask.id || (waiting !== null && waiting.name !== name)) {
        dropRenameRequest(root, ask.id);
        return { ok: true, queued: false, newId: ask.id };
      }
    }
    if (agent?.archived === true) return no('This agent is archived. Restore it first, then rename it.');
    const character = ask.character === undefined ? waiting?.character : changed;
    const request: RenameRequest = { request: randomUUID(), id: ask.id, newId, name, ...(character ? { character } : {}), at: new Date().toISOString() };
    mkdirSync(join(root, QUEUE_DIR), { recursive: true });
    replaceFile(file, JSON.stringify(request, null, 2) + '\n');
    return { ok: true, queued: true, newId };
  } catch (e) { return no(e instanceof Error ? e.message : String(e)); }
}

/** The name and character a waiting rename of this agent will give it, or null. */
export function queuedRename(hiveRoot: string, id: string): QueuedRename | null {
  const waiting = readRequests(hiveRoot).find((e) => e.value?.id === id)?.value;
  return waiting ? { name: waiting.name, ...(waiting.character ? { character: waiting.character } : {}) } : null;
}
/** Takes a waiting rename back, whatever name it asked for. */
export const dropRenameRequest = (hiveRoot: string, id: string): void => rmSync(requestFile(hiveRoot, id), { force: true });
