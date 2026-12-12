import type { admitSpawn } from './spawnGate';

type Gate = ReturnType<typeof admitSpawn>;
export type GateRefusal = { ok: false; held?: true; error: string };

/** The result a refused gate hands the caller: a Boss hold keeps held:true so callers retry quietly. */
export function refusedGateResult(
  gate: Extract<Gate, { error: string }>, agentId: string | undefined, bossId: string | null | undefined,
  appendLog: (row: { kind: string; agentId?: string | null; reason: string }) => void
): GateRefusal {
  if (gate.reason === 'boss-pty-held') {
    appendLog({ kind: 'boss-pty-held', agentId: bossId, reason: gate.error });
    return { ok: false, held: true, error: gate.error };
  }
  appendLog({ kind: 'spawn-held', agentId, reason: 'restart-pending' });
  return { ok: false, error: gate.error };
}

/** The refusal reason to log for a spawn result, or null: a held Boss retry already wrote its own boss-pty-held row. */
export function spawnRefusalReason(res: { ok: boolean; held?: boolean; error?: string }): string | null {
  if (res.ok || res.held) return null;
  return res.error ?? 'refused';
}
