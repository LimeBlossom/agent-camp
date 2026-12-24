import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cleanGitEnv } from './suiteNode';
import type { GitCmd, GtPhase, GtPhaseReporter } from './gtMergeSuite';

/** Slowest test files a suite-finished row names; keeps the row small. */
export const SUITE_ROW_SLOWEST_FILES = 20;

/** A test file and its wall time in ms, as the suite reporter measured it. */
export type FileTime = [file: string, ms: number];

/** What one merge queue job's suite runs add to its suite-finished row. */
export class SuiteRowNote {
  private readonly spent = new Map<GtPhase, number>();
  private readonly open = new Map<GtPhase, number>();

  /** One WWR gate phase starting or ending (card 575). */
  readonly phase: GtPhaseReporter = ({ phase, state }) => {
    const since = this.open.get(phase);
    if (state === 'start') {
      if (since === undefined) this.open.set(phase, Date.now());
    } else if (since !== undefined) {
      this.open.delete(phase);
      this.spent.set(phase, (this.spent.get(phase) ?? 0) + Date.now() - since);
    }
  };

  /** The phases running now, joined. */
  openPhases(): string {
    return [...this.open.keys()].join('+') || 'between phases';
  }

  /** phaseMs for the row, a phase still running counted up to now; empty when no phase was reported. */
  phaseFields(): { phaseMs?: Record<string, number> } {
    const total = new Map(this.spent);
    for (const [phase, since] of this.open) total.set(phase, (total.get(phase) ?? 0) + Date.now() - since);
    return total.size ? { phaseMs: Object.fromEntries(total) } : {};
  }
  private readonly runs: { commit: string; narrowed: boolean; times?: readonly FileTime[] }[] = [];

  ran(commit: string, narrowed: boolean): void { this.runs.push({ commit, narrowed }); }

  timed(commit: string, times: readonly FileTime[]): void {
    for (const run of this.runs) if (run.commit === commit) run.times = times;
  }

  /** From the job's first full run, else its first run. A tree that cannot be read is left out, never thrown. */
  async fields(repo: string, git?: GitCmd): Promise<{ testedTree?: string; slowestFiles?: FileTime[] }> {
    const run = this.runs.find((r) => !r.narrowed) ?? this.runs[0];
    if (!run) return {};
    const tree = await treeOf(repo, run.commit, git);
    const slowest = [...(run.times ?? [])].sort((a, b) => b[1] - a[1]).slice(0, SUITE_ROW_SLOWEST_FILES);
    return { ...(tree ? { testedTree: tree } : {}), ...(slowest.length ? { slowestFiles: slowest.map(([file, ms]): FileTime => [file, Math.round(ms)]) } : {}) };
  }
}

async function treeOf(repo: string, commit: string, git?: GitCmd): Promise<string | null> {
  const args = ['rev-parse', '--verify', '--quiet', `${commit}^{tree}`];
  try {
    if (git) {
      const res = git(repo, args);
      return res.status === 0 ? res.stdout.trim() || null : null;
    }
    const { stdout } = await promisify(execFile)('git', ['-C', repo, ...args], { env: cleanGitEnv() });
    return stdout.trim() || null;
  } catch (error) {
    console.error('[suite-row-fields]', error);
    return null;
  }
}
