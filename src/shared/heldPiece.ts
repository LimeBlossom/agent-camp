import { campToolCall, type CampToolEngine } from './campToolCall';

/** The piece a held done waits for (held-dones.json), and who may still supply it. */
export type HeldPiece = 'tokens' | 'testsReady' | 'typecheck' | 'typecheckRun' | 'symptomCheck' | 'ruleCheck';
export type HeldPieceRecord = { from?: unknown; piece?: unknown; reason?: unknown };

/** The card fields that supply a piece. A typecheck hold waits for a commit and a typecheckRun hold for a finished run, so no field supplies either. */
const PIECE_FIELDS: Record<string, readonly string[]> = {
  tokens: ['tokens'],
  testsReady: ['testsReady'],
  symptomCheck: ['symptomCheck', 'cannotReproduce'],
  // Its note comes with it: confirmsReleasedHold (ruleCheck.ts) admits the pair.
  ruleCheck: ['ruleCheck']
};

/** What a worker is told when it reaches for an unassigned card its own done is held on, or undefined when that is not the case. */
export function heldPieceHint(held: HeldPieceRecord | undefined, agentId: string, assignee: unknown, engine: CampToolEngine): string | undefined {
  if (assignee || !held || held.from !== agentId) return undefined;
  const fields = PIECE_FIELDS[String(held.piece)] ?? [];
  const why = typeof held.reason === 'string' && held.reason ? ` (${held.reason})` : '';
  // patch_my_card has no testsReady field: finish_card records it.
  const how = held.piece === 'testsReady' ? `call ${campToolCall('finish_card', engine)} with uncovered`
    : held.piece === 'ruleCheck' ? `send ruleCheck and notesAppend together with ${campToolCall('patch_my_card', engine)}`
      : `send only ${fields.join(' or ')} with ${campToolCall('patch_my_card', engine)}`;
  const need = fields.length ? `; if it still needs the piece, ${how}` : '';
  return `your done on it is held${why} and replays itself, so send no done again${need}`;
}

/** Whether `agentId` may send these fields for a card it does not hold: the card has no assignee, the agent's own done
 *  is held on it, and every field supplies the piece that done waits for. `fields` leaves out the id. */
export function mayPatchHeldPiece(held: HeldPieceRecord | undefined, agentId: string, assignee: unknown, fields: readonly string[]): boolean {
  if (assignee || !held || held.from !== agentId || !fields.length) return false;
  const allowed = PIECE_FIELDS[String(held.piece)] ?? [];
  return fields.every((f) => allowed.includes(f));
}
