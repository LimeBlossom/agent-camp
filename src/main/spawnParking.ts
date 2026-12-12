/**
 * Spawn requests parked because their only obstacle is engine quota. Each parked request
 * mails the Boss once when it parks and once when it finally starts; retry ticks stay silent.
 */
export class SpawnParking {
  private readonly parked = new Set<string>();

  /** True the first time a request parks (mail the Boss); false on every later retry tick. */
  park(requestPath: string): boolean {
    if (this.parked.has(requestPath)) return false;
    this.parked.add(requestPath);
    return true;
  }

  /** True when a parked request starts (mail the Boss once); false for one that never waited. */
  started(requestPath: string): boolean {
    return this.parked.delete(requestPath);
  }

  /** Drop a request that failed or vanished, so a resubmit mails again. */
  forget(requestPath: string): void {
    this.parked.delete(requestPath);
  }
}
