/** Keeps the Unity slot a merge-gate run just freed for the gate's next request. The gate reads the
 *  result and writes its next request a few seconds later; agent requests already queued would take the slot in that gap. */

export const UNITY_GATE_HOLD_DEFAULT_SEC = 30;

export class GateHold {
  private until = 0;
  constructor(private readonly holdSec: () => unknown, private readonly now: () => number) {}

  private sec(): number {
    const v = this.holdSec();
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : UNITY_GATE_HOLD_DEFAULT_SEC;
  }

  gateRunEnded(): void { this.until = this.now() + this.sec() * 1000; }
  gateRunStarted(): void { this.until = 0; }

  /** Why an agent request waits, or null. Agents may fill every slot but one while the hold lasts. */
  agentBusyReason(running: number, max: number): string | null {
    if (this.now() >= this.until || running < max - 1) return null;
    return 'one Unity slot is kept for the merge gate\'s next run (unityGateHoldSec); this one starts when the gate takes it or the hold ends';
  }
}
