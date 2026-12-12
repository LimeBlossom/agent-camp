/** Card 2478: work reaches a worker only as a card. Messages to a worker carry information
 *  (inform, agree, refuse, done); an act that asks for work is refused with the card instruction. */

/** Acts that ask the recipient to do something; to a card worker they are refused. */
export const WORK_ACTS: readonly string[] = ['request', 'query', 'propose'];

/** Spawn-request workers are hired with one objective, their session seed; they are not card workers. */
export const SPAWN_WORKER_PREFIX = 'worker-';

export function isSpawnWorkerId(id: string): boolean {
  return id.startsWith(SPAWN_WORKER_PREFIX);
}

/** A send-back (rework) is a card move, so it is judged by the rework path, not here. */
export function asksForWork(act: unknown, rework?: unknown): boolean {
  return typeof act === 'string' && WORK_ACTS.includes(act) && !rework;
}

export function workMailRefusal(to: string): string {
  return `work reaches ${to} only as a card: create_card or patch_card (a send-back is patch_card rework); send carries only inform, agree, refuse or done to a worker`;
}
