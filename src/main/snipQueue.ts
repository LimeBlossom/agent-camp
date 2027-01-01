/**
 * Snips taken while Camp was closed. The standalone snip leaves one folder per snip in <hive>/snip-queue/;
 * Camp files each through fileSnipCard, so the harness stays the only writer of cards.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeTreeSync } from './removeTree';
import { snipSetPriority } from '../shared/snip';
import { snipCardId, type FileSnipResult, type SnipInput } from './snipCard';

export const SNIP_QUEUE_DIR = 'snip-queue';
const FAILED_DIR = '.failed';

/** Saves the snip for Camp to file; the id is the one its card will normally get. */
export function queueSnip(hiveRoot: string | null, input: SnipInput): FileSnipResult {
  if (!hiveRoot) return { ok: false, error: 'no hive to file into: set the harness home in Camp settings' };
  const cardId = snipCardId(input.now);
  const queue = join(hiveRoot, SNIP_QUEUE_DIR);
  const name = `${cardId}-${process.pid}`;
  // Written under a dot name and renamed, so Camp never reads half a snip.
  const partial = join(queue, `.${name}`);
  try {
    mkdirSync(partial, { recursive: true });
    const { png, now, ...rest } = input;
    writeFileSync(join(partial, 'snip.png'), png);
    writeFileSync(join(partial, 'snip.json'), JSON.stringify({ ...rest, now: now.toISOString() }));
    renameSync(partial, join(queue, name));
    return { ok: true, cardId };
  } catch (e) {
    removeTreeSync(partial);
    return { ok: false, error: `could not save the snip: ${(e as Error).message}` };
  }
}

function readQueued(dir: string): SnipInput {
  const raw = JSON.parse(readFileSync(join(dir, 'snip.json'), 'utf8')) as Record<string, unknown>;
  const context = raw.context as SnipInput['context'] | undefined;
  const now = new Date(String(raw.now));
  if (!context?.window || !Array.isArray(context.logs) || !Array.isArray(context.errors) || Number.isNaN(now.getTime())) throw new Error('snip.json is not a snip');
  return {
    note: typeof raw.note === 'string' ? raw.note : '',
    mode: raw.mode === 'backlog' ? 'backlog' : 'start',
    priority: snipSetPriority(raw.priority),
    context, now, png: readFileSync(join(dir, 'snip.png'))
  };
}

/** Files every queued snip, oldest first. An unreadable one moves to .failed; one that could not be filed stays for the next pass. */
export function fileQueuedSnips(hiveRoot: string | null, file: (input: SnipInput) => FileSnipResult, log: (line: string) => void): void {
  if (!hiveRoot) return;
  const queue = join(hiveRoot, SNIP_QUEUE_DIR);
  let names: string[];
  try { names = readdirSync(queue).filter((n) => !n.startsWith('.')).sort(); } catch { return; }
  for (const name of names) {
    const dir = join(queue, name);
    let input: SnipInput;
    try { input = readQueued(dir); } catch (e) {
      mkdirSync(join(queue, FAILED_DIR), { recursive: true });
      renameSync(dir, join(queue, FAILED_DIR, name));
      log(`queued snip ${name} moved to ${FAILED_DIR}: ${(e as Error).message}`);
      continue;
    }
    const out = file(input);
    if (!out.ok) { log(`queued snip ${name} not filed: ${out.error}`); continue; }
    removeTreeSync(dir);
    log(`snip taken while Camp was closed filed as ${out.cardId}`);
  }
}
