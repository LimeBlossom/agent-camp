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

/** Process claim (test/process-claims.test.cjs). Prompts and docs interpolate it. */
export const WORK_AS_CARD_CLAIM = 'Work reaches a worker only as a card, so request, query and propose go to boss.';

/** Process claim (test/work-only-as-cards-2478.test.cjs): the acts asksForWork lets through. The refusal states it too. */
export const SEND_ACTS_CLAIM = 'send carries only inform, agree, refuse or done to a worker';

export function workMailRefusal(to: string): string {
  return `work reaches ${to} only as a card: create_card or patch_card (a send-back is patch_card rework); ${SEND_ACTS_CLAIM}`;
}
