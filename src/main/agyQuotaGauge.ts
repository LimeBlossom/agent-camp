/** Cached agy quota reading, refreshed every 5 minutes and on demand (at most once a minute). */
import { AGY_PROBE_EVERY_MS, agyProbeLogEvent, agySignedOutAfter, type AgyQuota } from './agyQuotaParse';
import { agyProbeEngineDown } from './engineOutage';

const MIN_ON_DEMAND_GAP_MS = 60_000;

export type AgyProbe = (cwd: string) => Promise<{ quota: AgyQuota } | { error: string }>;

/** The probe, tried a second time at once when it says the agy CLI is down: that answer holds agy for every agent. */
export const retryDownProbe = (probe: AgyProbe): AgyProbe => async (cwd) => {
  const first = await probe(cwd);
  return 'error' in first && agyProbeEngineDown(first.error) ? probe(cwd) : first;
};

export class AgyQuotaGauge {
  private last: AgyQuota | null = null;
  private lastError: string | null = null;
  private signedOut = false;
  private failures = 0;
  private lastAttempt = 0;
  private running: Promise<void> | null = null;
  private followUp: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly probe: AgyProbe,
    private readonly workspace: () => string | null,
    private readonly log: (event: Record<string, unknown>) => void = () => {},
    private readonly every = AGY_PROBE_EVERY_MS
  ) {}

  get(): { quota: AgyQuota | null; error: string | null; signedOut: boolean } {
    return { quota: this.last, error: this.lastError, signedOut: this.signedOut };
  }

  refresh(force = false): Promise<void> {
    if (this.running) {
      if (!force) return this.running;
      // A probe already in flight may have read the old login; a forced call needs one that starts after it.
      this.followUp ??= this.running.then(() => { this.followUp = null; return this.refresh(true); });
      return this.followUp;
    }
    if (!force && Date.now() - this.lastAttempt < MIN_ON_DEMAND_GAP_MS) return Promise.resolve();
    const cwd = this.workspace();
    if (!cwd) { this.settle('no folder agy already trusts'); return Promise.resolve(); }
    this.lastAttempt = Date.now();
    this.running = this.probe(cwd).then((r) => {
      if ('quota' in r) { this.last = r.quota; this.settle(null); }
      else { this.settle(r.error); console.warn('[agy-quota]', r.error); }
    }).finally(() => { this.running = null; });
    return this.running;
  }

  private settle(error: string | null): void {
    this.failures = error === null ? 0 : this.failures + 1;
    const event = agyProbeLogEvent(this.lastError, error, this.failures, this.last?.at);
    this.lastError = error;
    this.signedOut = agySignedOutAfter(this.signedOut, error);
    if (event) this.log(event);
  }

  start(): void {
    if (this.timer) return;
    setTimeout(() => { void this.refresh(true); }, 20_000).unref?.();
    this.timer = setInterval(() => { void this.refresh(true); }, this.every);
  }
}
