import { readFile, writeFile } from 'node:fs/promises';
import type { SuiteRun } from './campMergeSuite';
import { deadlineError, type ExecInGroupError } from './jobDeadline';

// Why a WWR gate lane left no usable results: the verdict and the batch log keep only an error's first line.

const OUTPUT_TAIL_LINES = 40;
/** MSBuild lines carry two absolute paths each; past this they only repeat them. */
const OUTPUT_LINE_CHARS = 500;
const CAUSE_CHARS = 200;
const CAUSE_LINE = /: error |exited with error|^\s*(error\b(?! message:)|unhandled exception\b)|error initializing|no test is available/i;
/** A test's line from dotnet's console logger, printed as each test finishes. */
const FINISHED_TEST = /^\s*(Passed|Failed|Skipped) \S.*$/;

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function outputTail(label: string, text: string): string[] {
  const lines = text.split('\n').map((l) => l.trimEnd().slice(0, OUTPUT_LINE_CHARS)).filter(Boolean).slice(-OUTPUT_TAIL_LINES);
  return lines.length ? [`--- ${label} (last ${lines.length} lines)`, ...lines] : [];
}

/** The first line names the exit and the likeliest cause; the run's own output follows. */
export function laneError(what: string, exit: string, outputs: Array<[label: string, text: string]>): Error {
  const line = outputs.flatMap(([, text]) => text.split('\n')).find((l) => CAUSE_LINE.test(l));
  const cause = line ? `: ${line.trim().replace(/(\/[^\s/:'"[\]]+)+\//g, '').slice(0, CAUSE_CHARS)}` : '';
  return new Error([`${what} (${exit}${cause})`, ...outputs.flatMap(([label, text]) => outputTail(label, text))].join('\n'));
}

/** Parses a lane's results file; a missing or unusable one throws with the run's own output. */
export async function laneResults(file: string, parse: (xml: string) => SuiteRun, missing: string, exit: string, outputs: Array<[string, string]>): Promise<SuiteRun> {
  try {
    return parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw laneError((error as NodeJS.ErrnoException).code === 'ENOENT' ? missing : errorText(error).split('\n')[0], exit, outputs);
  }
}

export interface CoreLaneFiles {
  trx: string;
  /** Where the tests a stopped run had finished are kept, outside the run folder that is removed. */
  finishedTests: string;
  timeoutMs: number;
  /** The lane's abort signal; its reason says whether the gate's deadline or the other lane stopped it. */
  signal?: AbortSignal;
}

/** A dotnet that was stopped answers for nothing, also when it left a partial TRX. */
async function stoppedCore(error: ExecInGroupError, files: CoreLaneFiles, deadline?: Error): Promise<Error> {
  const finished = (error.stdout ?? '').split('\n').filter((l) => FINISHED_TEST.test(l));
  const how = deadline ? `was stopped: ${deadline.message}`
    : error.killed ? `timed out after ${Math.max(1, Math.round(files.timeoutMs / 60_000))} min`
    : error.signal ? `was killed by ${error.signal}` : `failed: ${error.message}`;
  const kept = finished.length
    ? await writeFile(files.finishedTests, finished.join('\n') + '\n').then(() => `, list in ${files.finishedTests}`, () => '')
    : '';
  const stopped = laneError(`Core dotnet ${how}`, `${finished.length} tests finished${kept}`, [['dotnet stdout', error.stdout ?? ''], ['dotnet stderr', error.stderr ?? '']]);
  return Object.assign(stopped, { testsFinished: finished.length, ...(error.killed ? { laneOutcome: 'timeout' as const } : {}) });
}

/** The Core lane's verdict from its dotnet run. A red run exits non-zero and still writes its TRX. A run aborted by
 *  anything but the gate's deadline (the other lane failed, a quit) rethrows as it is, with `aborted` set. */
export async function judgeCore(run: Promise<{ stdout: string; stderr: string }>, files: CoreLaneFiles, parse: (xml: string) => SuiteRun): Promise<SuiteRun> {
  let code = 0;
  let out: { stdout: string; stderr: string };
  try {
    out = await run;
  } catch (error) {
    const failed = error as ExecInGroupError;
    if (failed.aborted) {
      const deadline = deadlineError(files.signal?.reason);
      throw deadline ? await stoppedCore(failed, files, deadline) : failed;
    }
    if (typeof failed.code !== 'number') throw await stoppedCore(failed, files);
    code = failed.code;
    out = failed;
  }
  return laneResults(files.trx, parse, 'Core wrote no test results', `dotnet exit ${code}`, [['dotnet stdout', out.stdout], ['dotnet stderr', out.stderr]]);
}

/** The error of a voided run. A Core lane that failed by itself is reported even when EditMode voided the run first;
 *  one that was only stopped is not. */
export function voidedRunError(voidedBy: unknown, core: PromiseSettledResult<unknown>): unknown {
  if (core.status !== 'rejected' || core.reason === voidedBy || (core.reason as { aborted?: boolean } | null)?.aborted) return voidedBy;
  return new Error(`${errorText(core.reason)}\n--- EditMode failed too\n${errorText(voidedBy)}`);
}
