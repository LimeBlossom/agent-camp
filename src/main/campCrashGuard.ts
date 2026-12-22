import { spawn } from 'node:child_process';
import { closeSync, openSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { appImageEnv } from './campAppImageLaunch';

/** Its own scope: a scope that systemd stops takes everything in it, so the guard cannot share Camp's. */
export function crashGuardArgv(script: string, pid: number, logOffset: number): string[] {
  return ['--user', '--scope', '--collect', '--slice=camp-ui.slice', '-q', script, '--after-crash', String(pid), String(logOffset)];
}

/** Starts tools/camp-restart --after-crash, which outlives Camp and starts it again when it ends with no camp-quit row.
 *  Call it after the app-start row: until then a planned restart's watchdog owns a failed start.
 *  onFailure runs when the guard could not start or ended with an error while Camp is up. */
export function startCrashGuard(deps: {
  pid: number;
  log: string;
  installDir: string;
  script: string;
  onFailure: (reason: string) => void;
}): void {
  const { script } = deps;
  const output = join(deps.installDir, 'crash-guard.log');
  let fd: number | undefined;
  try {
    fd = openSync(output, 'a');
    const child = spawn('systemd-run', crashGuardArgv(script, deps.pid, statSync(deps.log).size), {
      detached: true, stdio: ['ignore', fd, fd], cwd: homedir(), env: appImageEnv()
    });
    child.once('error', (error) => deps.onFailure(String(error)));
    child.once('exit', (code, signal) => {
      if (code !== 0) deps.onFailure(`${script} ended (${signal ?? code}); its output is in ${output}`);
    });
    child.unref();
  } catch (error) {
    deps.onFailure(String(error));
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
