import { launchAppImage } from './campAppImageLaunch';
import { execFile } from 'node:child_process';
import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CAMP_READY_TIMEOUT_MS as READY_TIMEOUT_MS, isCampRestartReplacement, repointFailedCurrent, runCampRestartWatchdog, waitForOldCampExit, weeklyModelCheckPaths, type WatchdogRequest } from './campRestart';
import { processIdentity } from './campActivity';
import { deliverWatchdogOutcome } from './campFailureDrop';

const POLL_MS = 250;
const CLI_MAINTENANCE_TIMEOUT_MS = 7 * 60_000;

function replacements(token: string): Map<number, string> {
  const result = new Map<number, string>();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const started = processIdentity(pid);
    if (!started) continue;
    try {
      if (isCampRestartReplacement(readFileSync(`/proc/${pid}/cmdline`, 'utf8'), token) &&
          processIdentity(pid) === started) result.set(pid, started);
    } catch { /* process exited or is owned by another user */ }
  }
  return result;
}

function startupReader(logPath: string): () => Record<string, unknown>[] {
  let offset = 0;
  let fileId: number | undefined;
  let partial = '';
  try {
    const stat = statSync(logPath);
    offset = stat.size;
    fileId = stat.ino;
  } catch { /* log will be created at boot */ }
  return () => {
    let fd: number;
    try { fd = openSync(logPath, 'r'); } catch { return []; }
    try {
      const { size, ino } = fstatSync(fd);
      if (ino !== fileId || size < offset) {
        offset = 0;
        partial = '';
        fileId = ino;
      }
      const bytes = Buffer.alloc(Math.min(size - offset, 128 * 1024));
      const count = readSync(fd, bytes, 0, bytes.length, offset);
      offset += count;
      const lines = (partial + bytes.toString('utf8', 0, count)).split('\n');
      partial = lines.pop() ?? '';
      return lines.flatMap((line) => {
        try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return []; }
      });
    } finally {
      closeSync(fd);
    }
  };
}

async function run(request: WatchdogRequest, root: string, oldPid: number, oldIdentity: string, readStartupEvents: () => Record<string, unknown>[]): Promise<void> {
  const wait = () => delay(POLL_MS);
  // Rows from before the quit (a host restart logs app-start too) say nothing about a second Camp.
  while (readStartupEvents().length) { /* skip to the end of the log */ }
  await runCampRestartWatchdog({
    ...request,
    timeoutMs: READY_TIMEOUT_MS,
    waitForOldExit: () => waitForOldCampExit({
      running: () => processIdentity(oldPid) === oldIdentity,
      kill: () => { try { process.kill(oldPid, 'SIGKILL'); } catch { /* gone already */ } },
      otherStarted: () => readStartupEvents().some((event) => event?.kind === 'app-start'),
      now: () => performance.now(),
      wait,
    }),
    beforeLaunch: request.weeklyModelCheck ? () => new Promise<void>((resolve, reject) => {
      execFile(weeklyModelCheckPaths().launcher, ['apply'], {
        env: { ...process.env, HIVE_ROOT: root },
        timeout: CLI_MAINTENANCE_TIMEOUT_MS,
      }, error => error ? reject(new Error(`Weekly checker exited before filing its result (${error.code ?? error.signal}).`)) : resolve());
    }) : undefined,
    launch: (path) => launchAppImage(path, path === request.execPath ? request.args : request.rollbackArgs),
    stopReplacement: async () => {
      for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
        for (const [pid, started] of replacements(request.token)) {
          if (processIdentity(pid) !== started) continue;
          try { process.kill(pid, signal); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
          }
        }
        const deadline = performance.now() + 2_000;
        while (replacements(request.token).size && performance.now() < deadline) await wait();
      }
      if (replacements(request.token).size) throw new Error('The failed replacement could not be stopped.');
    },
    verifyRollback: async () => {
      const deadline = performance.now() + READY_TIMEOUT_MS;
      while (performance.now() < deadline) {
        if (readStartupEvents().some((event) => event?.kind === 'app-start' &&
          event.restartToken === request.rollbackToken && event.sha === request.rollbackSha)) return true;
        await wait();
      }
      return false;
    },
    repointCurrent: () => { repointFailedCurrent(request.execPath, request.expectedSha, request.rollbackPath); },
    readStartupEvents,
    now: () => performance.now(),
    wait,
    fileFailure: (subject, body) => deliverWatchdogOutcome(root, subject, body)
  });
}

const [config, root, pid] = process.argv.slice(2);
if (process.send && config && root && pid) {
  const request = JSON.parse(config) as WatchdogRequest;
  const oldIdentity = processIdentity(Number(pid));
  if (!oldIdentity) throw new Error('Camp exited before it armed the watchdog.');
  const readStartupEvents = startupReader(join(root, 'log.jsonl'));
  process.once('message', (message) => {
    process.disconnect?.();
    if (message === 'launch') {
      void run(request, root, Number(pid), oldIdentity, readStartupEvents)
        .catch((error) => { console.error(`Camp watchdog for ${basename(request.execPath)}:`, error); process.exitCode = 1; });
    }
  });
  process.send('ready');
}
