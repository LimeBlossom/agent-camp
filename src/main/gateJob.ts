import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { parseEnvironValue } from './agentJobs';
import { killJobScope, killJobScopeAsync, type GateCommand } from './agentScope';
import { execInGroup, type ExecInGroupOptions } from './jobDeadline';
import { readProcBytes, settle } from './procEnviron';

// The one way a merge gate step runs: when it settles, no process it started is left. A child that opened its own session is
// out of a group kill's reach, so the step's systemd scope is killed whole and its tag finds what is left where there is none.

/** Inherited by every process of a run. test-support/tmp-cleanup.cjs replaces RUN_VAR per test file, as <ROOT_VAR>/<file>#<id>. */
const RUN_VAR = 'CAMP_TEST_RUN';
const ROOT_VAR = 'CAMP_TEST_RUN_ROOT';

const REAP_PASSES = 100;
const REAP_PAUSE_MS = 20;

/** A dotnet build that leaves no server running. A reused MSBuild node could also be serving someone else's build when the
 *  gate kills its own processes. */
export const NO_BUILD_SERVERS = { MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_USE_MSBUILD_SERVER: '0', UseSharedCompilation: 'false' } as const;

/** Every process but this one; empty where there is no /proc. */
function otherPids(): number[] {
  try { return readdirSync('/proc').map(Number).filter((pid) => Number.isInteger(pid) && pid !== process.pid); } catch { return []; }
}

/** SIGKILLs the process when it is the run's. 'unread' while that cannot be told (a zombie has no environment). */
function killIfTagged(pid: number, root: string): 'killed' | 'unread' | 'spared' {
  const environ = readProcBytes(pid);
  if (environ === 'unsettled') return 'unread';
  if (environ === 'gone' || !parseEnvironValue(environ, RUN_VAR)?.startsWith(`${root}/`)) return 'spared';
  try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  return 'killed';
}

/** One pass over the run without waiting; both lists empty once all of it is gone. */
function killTagged(root: string): { killed: number[]; unread: number[] } {
  const found = { killed: [] as number[], unread: [] as number[] };
  for (const pid of otherPids()) {
    const what = killIfTagged(pid, root);
    if (what !== 'spared') found[what].push(pid);
  }
  return found;
}

function warnAlive(killed: number[], unread: number[]): void {
  const said = [
    killed.length ? `still alive after SIGKILL: ${killed.join(', ')}` : '',
    unread.length ? `could not be read, may still be running: ${unread.join(', ')}` : ''
  ].filter(Boolean);
  if (said.length) console.error(`[gate-job] ${said.join('; ')}`);
}

/** Scans again after each kill, so a process forked during a scan, or unread in one, is caught by a later one. */
async function reapTagged(root: string): Promise<void> {
  let left = killTagged(root);
  for (let pass = 1; (left.killed.length || left.unread.length) && pass < REAP_PASSES; pass++) {
    await new Promise((resolve) => setTimeout(resolve, REAP_PAUSE_MS));
    left = killTagged(root);
  }
  warnAlive(left.killed, left.unread);
}

/** execInGroup for a command from inGateScope. Settles as execInGroup does, after every process of the run is killed. */
export async function execGateJob(command: GateCommand, options: ExecInGroupOptions): Promise<{ stdout: string; stderr: string }> {
  const base = options.env ?? process.env;
  // A gate run inside a test extends that test run's root, so the outer run still finds what a killed inner one left.
  const root = `${base[ROOT_VAR] ? `${base[ROOT_VAR]}/` : ''}gate-${randomBytes(8).toString('hex')}`;
  const env = { ...base, [ROOT_VAR]: root, [RUN_VAR]: `${root}/gate` };
  const running = execInGroup(command.file, command.args, { ...options, env });
  // A capped quit drain aborts and exits at once, before the cleanup below could run. Added after execInGroup's own
  // listener, so the group that starts new processes is dead first.
  const onAbort = (): void => {
    if (command.unit) killJobScope(command.unit);
    warnAlive([], settle(otherPids(), (pid) => killIfTagged(pid, root) !== 'unread'));
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await running;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    if (command.unit) await killJobScopeAsync(command.unit);
    await reapTagged(root);
  }
}
