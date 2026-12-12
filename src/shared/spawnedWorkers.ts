/**
 * Single-card spawned workers (card 2009). A spawn request records the card(s) the worker exists
 * for. When the last of them closes the worker is archived, a different card cannot be assigned to
 * it (the refusal points at the pool), a status-only wake of its card is refused, and a change
 * request on its card releases the card to the pool and retires the worker.
 */

/** A worker as the registry holds it: `spawnedFor` is absent for a legacy spawn. */
export interface SpawnedWorkerRecord {
  id: string;
  archived?: boolean;
  spawnedFor?: string[];
}

/** The part of a card these rules read. */
export interface SpawnedWorkerCard {
  id: string;
  status: 'todo' | 'doing' | 'blocked' | 'done';
  assignee?: string;
  assignment?: string;
}

/** The status-only and assignment fields of a patch that these rules read. */
export interface SpawnedWorkerPatch {
  status?: string;
  assignee?: string;
  assignment?: string;
  notesAppend?: string;
}

export type SpawnedForResult = { ok: true; cards: string[] } | { ok: false; reason: string };

/** A card id as the hive writes them: the same shape the spawn path accepts for a file name. */
const CARD_ID = /^[A-Za-z0-9._-]+$/;

function activeSpawnedWorker(worker: SpawnedWorkerRecord | undefined): worker is SpawnedWorkerRecord & { spawnedFor: string[] } {
  return !!worker && !worker.archived && Array.isArray(worker.spawnedFor) && worker.spawnedFor.length > 0;
}

/** The cards a spawn request exists for, from its `cardId` and/or `cards` fields. */
export function spawnedForFromRequest(raw: { cardId?: unknown; cards?: unknown }): SpawnedForResult {
  const cards: string[] = [];
  if (raw.cardId !== undefined) {
    if (typeof raw.cardId !== 'string' || !CARD_ID.test(raw.cardId)) return { ok: false, reason: '"cardId" must be a card id' };
    cards.push(raw.cardId);
  }
  if (raw.cards !== undefined) {
    if (!Array.isArray(raw.cards) || raw.cards.some((c) => typeof c !== 'string' || !CARD_ID.test(c))) {
      return { ok: false, reason: '"cards" must be a list of card ids' };
    }
    for (const c of raw.cards as string[]) if (!cards.includes(c)) cards.push(c);
  }
  return { ok: true, cards };
}

/** Workers to archive now that `closedCardId` has closed: each one records that card and every
 *  card it records is done. A legacy worker (no recorded cards) is never retired by a close. */
export function retiredOnClose(closedCardId: string, workers: readonly SpawnedWorkerRecord[], cards: SpawnedWorkerCard[]): string[] {
  const done = (id: string) => cards.some((c) => c.id === id && c.status === 'done');
  return workers
    .filter(activeSpawnedWorker)
    .filter((w) => w.spawnedFor.includes(closedCardId) && w.spawnedFor.every(done))
    .map((w) => w.id);
}

/** A refusal for assigning `cardId` to a spawned worker that exists for other cards, or undefined. */
export function singleCardAssignmentRefusal(cardId: string, workerId: string, workers: readonly SpawnedWorkerRecord[]): string | undefined {
  const worker = workers.find((w) => w.id === workerId);
  if (!activeSpawnedWorker(worker) || worker.spawnedFor.includes(cardId)) return undefined;
  return `${workerId} was spawned for ${worker.spawnedFor.join(', ')} and is retired when that card closes; ${cardId} goes to the pool (assignment: pool) for a worker that is free.`;
}

/** The worker that a card is recorded against, when that worker was spawned for it. */
function ownerOf(card: SpawnedWorkerCard, workers: readonly SpawnedWorkerRecord[]): SpawnedWorkerRecord & { spawnedFor: string[] } | undefined {
  const worker = workers.find((w) => w.id === card.assignee);
  return activeSpawnedWorker(worker) && worker.spawnedFor.includes(card.id) ? worker : undefined;
}

/** A refusal for a status-only wake (todo or doing) of a card still owned by its single-card worker. */
export function singleCardWakeRefusal(card: SpawnedWorkerCard, patch: SpawnedWorkerPatch, workers: readonly SpawnedWorkerRecord[]): string | undefined {
  if (patch.status !== 'todo' && patch.status !== 'doing') return undefined;
  if (patch.status === card.status) return undefined;
  if (patch.assignee !== undefined || patch.assignment !== undefined) return undefined;
  const owner = ownerOf(card, workers);
  if (!owner) return undefined;
  return `${card.id} is still assigned to ${owner.id}, which was spawned for this card only; set a new assignee in the same edit, or move the card to the pool (assignment: pool), so the old worker is not woken.`;
}

/** The release a change request makes on a single-card worker's card: back to the pool, and the
 *  worker is archived. undefined when the card is not owned by such a worker. */
export function singleCardChangeRequestRelease(card: SpawnedWorkerCard, workers: readonly SpawnedWorkerRecord[]): { patch: { assignment: 'pool'; assignee: ''; status: 'todo' }; archive: string } | undefined {
  const owner = ownerOf(card, workers);
  if (!owner) return undefined;
  return { patch: { assignment: 'pool', assignee: '', status: 'todo' }, archive: owner.id };
}

const WORKER_ID_PREFIX = 'worker-';

/** The id a spawn request's worker runs under: its "name" field (sanitised, `worker-` added when
 *  missing), else its "id" field, else the request file's base name. Taken ids are refused. */
export function spawnWorkerId(
  raw: { name?: unknown; id?: unknown },
  fileBase: string,
  isTaken: (workerId: string) => boolean
): { ok: true; workerId: string; reqId: string } | { ok: false; reason: string } {
  const pick = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const wanted = pick(raw.name) || pick(raw.id) || fileBase;
  const safe = wanted.replace(/[^A-Za-z0-9._-]/g, '-');
  const workerId = safe.startsWith(WORKER_ID_PREFIX) ? safe : WORKER_ID_PREFIX + safe;
  if (isTaken(workerId)) return { ok: false, reason: `worker "${workerId}" already running` };
  return { ok: true, workerId, reqId: workerId.slice(WORKER_ID_PREFIX.length) };
}
