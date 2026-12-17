/**
 * Whether the agent-sdk route (API credit) is worth trying first for a review. A "Credit balance is too low"
 * failure marks it unavailable, with a time; later reviews go straight to the subscription engine. It is
 * re-probed once reprobeMs has passed, and restored when that run succeeds. One log row per state change.
 */

export const SDK_ROUTE_REPROBE_MS = 4 * 60 * 60 * 1000;
const CREDIT_LOW = /credit balance|billing_error|insufficient[_ ]credit/i;

export interface SdkRouteState { unavailableSince?: string; lastFailAt?: string }

export interface SdkRouteDeps {
  load: () => SdkRouteState;
  save: (s: SdkRouteState) => void;
  now: () => number;
  log: (e: Record<string, unknown>) => void;
  reprobeMs?: number;
}

export function isCreditLowReply(out: { ok?: boolean; stdout?: string; creditRefused?: boolean }): boolean {
  if (out.creditRefused) return true;
  return !out.ok && CREDIT_LOW.test(String(out.stdout ?? ''));
}

export class SdkRoute {
  constructor(private readonly d: SdkRouteDeps) {}

  /** A refusal reason while the route is off and no probe is due; null when the agent-sdk route may run (including a probe). */
  refusal(): string | null {
    const s = this.d.load();
    if (!s.unavailableSince) return null;
    const last = Date.parse(s.lastFailAt ?? s.unavailableSince);
    const due = !Number.isFinite(last) || this.d.now() - last >= (this.d.reprobeMs ?? SDK_ROUTE_REPROBE_MS);
    return due ? null : 'agent-sdk route unavailable: credit balance too low';
  }

  /** Records what an agent-sdk run came to. Logs only when the route flips. */
  record(out: { ok?: boolean; stdout?: string; creditRefused?: boolean }): void {
    const s = this.d.load();
    const at = new Date(this.d.now()).toISOString();
    if (isCreditLowReply(out)) {
      if (!s.unavailableSince) {
        this.d.log({ kind: 'merge-review-route', route: 'agent-sdk', state: 'unavailable', reason: 'credit balance too low' });
        this.d.save({ unavailableSince: at, lastFailAt: at });
      } else this.d.save({ ...s, lastFailAt: at });
    } else if (out.ok && s.unavailableSince) {
      this.d.log({ kind: 'merge-review-route', route: 'agent-sdk', state: 'available', since: s.unavailableSince });
      this.d.save({});
    }
  }
}
