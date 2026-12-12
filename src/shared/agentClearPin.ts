/**
 * Boss-only clearing of an agent's persisted model pin (same path as `/api/clear-pin`).
 * Validated twice with the same function: where the Boss queues it (camp MCP tool) and
 * where the harness receives it (hive outbox router), so a raw outbox file cannot skip
 * the checks. Pure.
 */

/** The harness act a queued clear_pin carries. */
export const CLEAR_PIN_ACT = 'clear-pin';

/** Ids that are one path segment; anything else cannot name an agent folder. */
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface ClearPinRequest {
  agentId: string;
  reason?: string;
}

export type ClearPinCheck = { ok: true; request: ClearPinRequest } | { ok: false; error: string };

export interface ClearPinRoster {
  godId: string | null;
  known(id: string): boolean;
  isGod(id: string): boolean;
}

export type ClearPinResult =
  | { ok: true; cleared: boolean; previousPin?: unknown }
  | { ok: false; error: string };

/** Whether `sender` may clear the model pin for `body.agentId`, and the request normalised. No side effects. */
export function validateClearPinRequest(sender: string, body: unknown, roster: ClearPinRoster): ClearPinCheck {
  if (!sender || (sender !== roster.godId && !roster.isGod(sender))) {
    return { ok: false, error: 'only the Boss may clear a model pin (forbidden)' };
  }
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const agentId = typeof b.agentId === 'string' ? b.agentId.trim() : '';
  if (!AGENT_ID.test(agentId)) return { ok: false, error: `invalid agentId "${String(b.agentId ?? '')}"` };
  if (!roster.known(agentId)) return { ok: false, error: `unknown agent "${agentId}" (not found on the floor)` };
  const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
  return { ok: true, request: { agentId, ...(reason ? { reason } : {}) } };
}
