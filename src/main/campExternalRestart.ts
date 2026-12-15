import { readFileSync, unlinkSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';

export const EXTERNAL_RESTART_FILE = 'camp-external-restart.json';
const TOKEN_ARG = '--camp-external-restart=';

export function externalRestartToken(args: string[]): string | undefined {
  const token = args.find((arg) => arg.startsWith(TOKEN_ARG))?.slice(TOKEN_ARG.length);
  return token && /^[a-f0-9]{32}$/.test(token) ? token : undefined;
}

export function readExternalRestart(path: string): { pid: number; token: string } | undefined {
  try {
    const request = JSON.parse(readFileSync(path, 'utf8'));
    if (Number.isSafeInteger(request?.pid) && request.pid > 1 &&
        typeof request.token === 'string' && /^[a-f0-9]{32}$/.test(request.token)) return request;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[camp-restart] request:', error);
  }
  return undefined;
}

/** Watch the directory so the command can publish a complete request by renaming it. */
export function watchExternalRestart(path: string, pid: number, quit: (request: { pid: number; token: string }) => void): FSWatcher {
  const check = (): void => {
    const request = readExternalRestart(path);
    if (request?.pid === pid) quit(request);
  };
  const watcher = watch(dirname(path), { persistent: false }, (_event, file) => {
    if (!file || file === basename(path)) check();
  });
  watcher.on('error', (error) => console.error('[camp-restart] watch:', error));
  check();
  return watcher;
}

/** tools/camp-restart reads the drain row for its token and waits up to capMs before it kills Camp. */
export async function drainForExternalRestart(deps: {
  token: string;
  capMs: number;
  /** Holds the merge lanes so no new gate starts that the quit would kill. */
  hold: () => void;
  drain: () => Promise<{ capped: boolean }>;
  log: (row: Record<string, unknown>) => void;
  quit: () => void;
}): Promise<void> {
  try {
    deps.hold();
    deps.log({ kind: 'external-restart-drain', token: deps.token, capMs: deps.capMs });
    const { capped } = await deps.drain();
    deps.log({ kind: 'external-restart-drained', token: deps.token, capped });
  } finally {
    deps.quit();
  }
}

/** After a forced stop the old process cannot report its live PTYs. Keep all
 * previously unarchived agents reachable through the normal dormancy path. */
export function recoverExternalRestart(
  path: string,
  pid: number,
  agents: Record<string, { archived?: boolean }>,
  park: (ids: string[]) => void,
  token?: string
): string[] {
  const request = readExternalRestart(path);
  // Only the launch the command started with this request's token may consume it; any other start leaves it alone.
  if (!request || !token || request.token !== token) return [];
  const ids = Object.keys(agents).filter((id) => !agents[id].archived);
  park(ids);
  // Another command may have started while this instance was booting.
  if (readExternalRestart(path)?.token === request.token) unlinkSync(path);
  return ids;
}
