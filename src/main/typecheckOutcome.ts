// What one `npm run typecheck` said. A run that was killed or never started says nothing about the types, so it is its
// own outcome: a caller has to handle it, and cannot read it as a type error or as a pass.
import os from 'node:os';

/** cleanup: the types passed, but the node_modules link the run made could not be taken out of the worktree. */
export type NoVerdictCause = 'timeout' | 'signal' | 'not-started' | 'cleanup';

export interface TypecheckNoVerdict {
  outcome: 'no-verdict';
  cause: NoVerdictCause;
  detail: string;
  durationMs: number;
  /** The host's 1-minute load average when the run ended. */
  load1: number;
  /** When the run ended; it also tells one run from the next on the same head. */
  endedAt: string;
}

export type TypecheckOutcome =
  | { outcome: 'passed'; detail: string }
  | { outcome: 'failed'; detail: string }
  | TypecheckNoVerdict;

/** How the typecheck child ended, from spawnSync or from an async child's close. */
export interface TypecheckExit {
  status: number | null;
  signal: string | null;
  timedOut: boolean;
  error?: string;
  output: string;
  durationMs: number;
}

/** A shell reports a child killed by signal n as exit 128 + n; Linux signals end at 64. */
const SIGNAL_EXIT_BASE = 128;
const MAX_SIGNAL = 64;
/** The shell found the command but could not run it, or did not find it. */
const NOT_STARTED_EXITS: readonly number[] = [126, 127];

export function noVerdict(cause: NoVerdictCause, detail: string, durationMs: number): TypecheckNoVerdict {
  return { outcome: 'no-verdict', cause, detail, durationMs, load1: os.loadavg()[0], endedAt: new Date().toISOString() };
}

function noVerdictCause(x: TypecheckExit): NoVerdictCause | null {
  if (x.timedOut) return 'timeout';
  if (x.signal || (x.status !== null && x.status > SIGNAL_EXIT_BASE && x.status <= SIGNAL_EXIT_BASE + MAX_SIGNAL)) return 'signal';
  if (x.error || x.status === null || NOT_STARTED_EXITS.includes(x.status)) return 'not-started';
  return null;
}

/** The one reading of a typecheck child's end, for the sync preflight and the done check alike. */
export function classifyTypecheck(x: TypecheckExit): TypecheckOutcome {
  const output = x.output.trim();
  if (x.status === 0 && !x.error) return { outcome: 'passed', detail: `npm run typecheck exited 0\n${output}` };
  const cause = noVerdictCause(x);
  if (!cause) return { outcome: 'failed', detail: `npm run typecheck exited ${x.status}\n${output}` };
  const end = x.error ?? (x.signal ? `ended by ${x.signal}` : `exited ${x.status}`);
  return noVerdict(cause, `npm run typecheck gave no verdict (${cause}: ${end}) after ${Math.round(x.durationMs / 1000)} s. This is not a type error; the check has to run again.\n${output}`, x.durationMs);
}
