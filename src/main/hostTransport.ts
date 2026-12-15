/**
 * HostHandle transports for the hive host (card task-20261213-hive-utility-process).
 * forkHostHandle: child_process.fork, used by node tests. utilityHostHandle: Electron utilityProcess, used by Camp.
 */
import { fork } from 'node:child_process';
import type { HostHandle, HostMessage } from './hostSupervisor';

export function forkHostHandle(entryPath: string, args: string[] = [], env?: NodeJS.ProcessEnv): HostHandle {
  const child = fork(entryPath, args, { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env: env ?? process.env, serialization: 'advanced' });
  child.on('error', () => { /* reported through exit */ });
  return {
    pid: child.pid,
    postMessage(m) { if (child.connected) child.send(m as never); },
    onMessage(cb) { child.on('message', (m) => cb(m as HostMessage)); },
    onExit(cb) { child.on('exit', (code) => cb(code)); },
    kill() { try { child.kill('SIGKILL'); } catch { /* gone */ } },
  };
}

/** Production transport. electron is required lazily so node tests can load this file. */
export function utilityHostHandle(entryPath: string, opts: { env?: NodeJS.ProcessEnv; execArgv?: string[] } = {}): HostHandle {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { utilityProcess } = require('electron') as typeof import('electron');
  const child = utilityProcess.fork(entryPath, [], {
    serviceName: 'camp-hive',
    stdio: 'inherit',
    env: opts.env ?? process.env,
    ...(opts.execArgv ? { execArgv: opts.execArgv } : {}),
  });
  let exited = false;
  const exitCbs: Array<(code: number | null) => void> = [];
  child.on('exit', (code) => { exited = true; for (const cb of exitCbs) cb(code); });
  return {
    get pid() { return child.pid; },
    postMessage(m) { if (!exited) child.postMessage(m); },
    onMessage(cb) { child.on('message', (m) => cb(m as HostMessage)); },
    onExit(cb) { exitCbs.push(cb); },
    kill() { if (!exited) { try { child.kill(); } catch { /* gone */ } } },
  };
}
