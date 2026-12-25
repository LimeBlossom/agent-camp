/**
 * Terminals that are running a CLI installer instead of an agent. Anything Camp
 * means to type there waits until the install has been resolved: by the relaunch
 * that follows a clean exit, or by the terminal closing without an agent.
 */
export interface InstallResult { ok: boolean; error?: string; resumed?: boolean; kickoff?: string; seedPrompt?: string; startDelivered?: boolean }

const waiting = new Map<string, { settled: Promise<InstallResult>; resolve: (result: InstallResult) => void }>();

export function beginInstall(id: string): void {
  if (waiting.has(id)) return;
  let resolve!: (result: InstallResult) => void;
  const settled = new Promise<InstallResult>((r) => { resolve = r; });
  waiting.set(id, { settled, resolve });
}

export function settleInstall(id: string, result: InstallResult): void {
  const entry = waiting.get(id);
  if (!entry) return;
  waiting.delete(id);
  entry.resolve(result);
}

/** Null when nothing is installing under this pty id. */
export function installSettled(id: string): Promise<InstallResult | null> {
  return waiting.get(id)?.settled ?? Promise.resolve(null);
}
