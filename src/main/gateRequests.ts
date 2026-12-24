// The merge gate asks the Unity broker for its EditMode run and waits for the answer inside this Camp process, so a
// gate request this process is not waiting on was left by a Camp that has ended: nobody reads its result.
const GATE_REQUEST_PREFIX = 'gt-gate-';
const awaited = new Set<string>();

export const ABANDONED_GATE_REASON = 'the merge gate that asked for this run ended with an earlier Camp; the gate files a new run';

export function newGateRequestId(nowMs: number): string {
  const reqId = `${GATE_REQUEST_PREFIX}${nowMs}-${Math.random().toString(36).slice(2, 8)}`;
  awaited.add(reqId);
  return reqId;
}

export function gateRequestSettled(reqId: string): void { awaited.delete(reqId); }

/** True for a merge gate request with no gate waiting on it. Card runs and other preflights are never abandoned here. */
export function gateRequestAbandoned(reqId: string): boolean {
  return reqId.startsWith(GATE_REQUEST_PREFIX) && !awaited.has(reqId);
}
