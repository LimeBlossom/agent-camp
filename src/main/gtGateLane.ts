import { readFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { removeTree } from './removeTree';
import type { SuiteRun } from './campMergeSuite';
import { ownerAlive, parseCampTempName } from './campTempDir';
import { errorText } from './gtLaneOutput';

// The WWR gate's lanes as processes on a shared machine: their CPU weight, their log rows and their run folders.

export const GATE_CPU_WEIGHT_DEFAULT = 500;
/** systemd's CPUWeight range; a scope with a value outside it fails to start. */
const CPU_WEIGHT_MIN = 1;
const CPU_WEIGHT_MAX = 10_000;

/** The gateCpuWeight setting, or the default when it is unset or no weight systemd takes. */
export function gateCpuWeight(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= CPU_WEIGHT_MIN && value <= CPU_WEIGHT_MAX ? value : GATE_CPU_WEIGHT_DEFAULT;
}

let cpuWeightSetting: () => unknown = () => undefined;
export function setGateCpuWeightSource(read: () => unknown): void {
  cpuWeightSetting = read;
}
export const currentGateCpuWeight = (): number => gateCpuWeight(cpuWeightSetting());

export interface GatePressure { load1: number | null; cpuSomeAvg10: number | null; ioSomeAvg10: number | null }

/** Machine load and PSI at one moment; null for what cannot be read. */
export function readGatePressure(read: (path: string) => string = (p) => readFileSync(p, 'utf8')): GatePressure {
  const take = (path: string, pattern: RegExp): number | null => {
    try {
      const m = pattern.exec(read(path));
      return m ? Number(m[1]) : null;
    } catch {
      return null;
    }
  };
  const some = /^some\b.*\bavg10=([\d.]+)/m;
  return { load1: take('/proc/loadavg', /^([\d.]+)/), cpuSomeAvg10: take('/proc/pressure/cpu', some), ioSomeAvg10: take('/proc/pressure/io', some) };
}

export type GateLaneOutcome = 'passed' | 'red' | 'timeout' | 'stopped' | 'no-results';

export interface GateLaneRow {
  lane: 'Core' | 'EditMode';
  head: string;
  outcome: GateLaneOutcome;
  wallMs: number;
  start: GatePressure;
  end: GatePressure;
  cpuWeight?: number;
  testsFinished?: number;
}

export interface GateLaneWatch<T> {
  lane: GateLaneRow['lane'];
  head: string;
  results: (value: T) => SuiteRun;
  /** True when this failure is only the run stopping the lane. */
  stopped: (error: unknown) => boolean;
  report?: (row: GateLaneRow) => void;
  cpuWeight?: number;
}

/** Passes the lane's promise through and reports one row when it settles. A report never changes the lane. */
export function timedLane<T>(run: Promise<T>, watch: GateLaneWatch<T>): Promise<T> {
  const startedAt = Date.now();
  const start = readGatePressure();
  const done = (outcome: GateLaneOutcome, testsFinished?: number): void => {
    try {
      watch.report?.({ lane: watch.lane, head: watch.head, outcome, wallMs: Date.now() - startedAt, start, end: readGatePressure(), ...(watch.cpuWeight === undefined ? {} : { cpuWeight: watch.cpuWeight }), ...(testsFinished === undefined ? {} : { testsFinished }) });
    } catch (error) {
      console.error('[gt-gate-lane]', error);
    }
  };
  return run.then((value) => {
    done(watch.results(value).failed ? 'red' : 'passed');
    return value;
  }, (error: unknown) => {
    const known = error as { laneOutcome?: GateLaneOutcome; testsFinished?: number } | null;
    const outcome = watch.stopped(error) ? 'stopped' : known?.laneOutcome ?? (/timed out|stalled/.test(errorText(error).split('\n')[0]) ? 'timeout' : 'no-results');
    done(outcome, known?.testsFinished);
    throw error;
  });
}

export const RUN_FOLDER_KIND = 'gt-run';
/** For the `run-*` folders made before run folders named their owner; age is all they can be judged by. */
const UNOWNED_RUN_MAX_AGE_MS = 24 * 60 * 60_000;

/** Removes the run folders a dead Camp left in this gate root. Never fails the gate. */
export async function sweepRunFolders(gateRoot: string): Promise<void> {
  for (const name of await readdir(gateRoot).catch(() => [])) {
    try {
      const dir = join(gateRoot, name);
      const named = parseCampTempName(name);
      const orphan = named ? named.kind === RUN_FOLDER_KIND && !ownerAlive(named.owner)
        : name.startsWith('run-') && Date.now() - (await stat(dir)).mtimeMs > UNOWNED_RUN_MAX_AGE_MS;
      if (orphan) await removeTree(dir);
    } catch { /* the next gate tries again */ }
  }
}
