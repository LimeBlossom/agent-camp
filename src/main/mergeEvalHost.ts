import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessFfMergeOutcome, HiveMessageLike, QueuedCampSuite, RosterEntry } from './harnessFfMerge';
import type { CampSuiteEvidence, CampSuitePlan } from './campMergeSuite';
import type { LandDeps, LandScope } from './mergeLandPush';
import type { RuleSkips } from './projects';
import type { PreflightOptions, PreflightResult } from './mergePreflight';
import type { ProjectSuite } from './projects';

// Card 3045: the router's merge evaluation (handleHarnessFfMerge and the queued Camp suite's rebase) runs dozens of git
// children. Spawned from Camp's 1 GB main process each one cost 0.1-1 s of main thread, so it all runs in one small
// child process instead (mergeEvalChild.ts), forked once and kept for the next done. On Camp quit the child sees its
// ipc channel close and exits after the request in hand, so a merge is never cut off midway.

export type LandCall = { kind: 'ask'; question: string; cardId?: string; scope?: LandScope } | { kind: 'log'; entry: Parameters<LandDeps['log']>[0] };

export interface FfMergeInput {
  sender: string;
  msg: HiveMessageLike;
  tasks: readonly unknown[];
  repos: { GT?: string; HoHo?: string; Camp?: string; [kind: string]: string | undefined };
  bases?: Record<string, string>;
  suites?: Record<string, ProjectSuite>;
  ruleSkips?: Record<string, RuleSkips>;
  localOnlyAgents?: string[];
  roster: readonly RosterEntry[];
  closing: boolean;
  campSuite?: CampSuiteEvidence;
  dryRun: boolean;
  expectedHead?: string;
  wakeCardIds: readonly string[];
}
export interface FfMergeEval { result: HarnessFfMergeOutcome | null; land: LandCall[] }
export interface PrepareSuiteInput { plan: QueuedCampSuite; workerIdle?: boolean }

export type MergeEvalRequest =
  | { id: number; op: 'ffMerge'; input: FfMergeInput }
  | { id: number; op: 'prepareSuite'; input: PrepareSuiteInput }
  | { id: number; op: 'preflight'; input: PreflightOptions };
export type MergeEvalReply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

export interface MergeEvalLaunch { execPath: string; args: string[] }

/** The built child entry. index.ts sets it to out/main/mergeEvalChild.js, beside index.js: this module's own
 *  __dirname is a shared chunk folder once bundled, so it cannot find the entry itself. */
let builtEntry: string | null = null;
export function setMergeEvalEntry(file: string): void {
  builtEntry = file;
}

/** The built entry index.ts named; from source (tests, dev) the TS entry through the repo's loader. Null when neither
 *  is there, and the caller evaluates in place. */
export function defaultMergeEvalLaunch(dir = __dirname): MergeEvalLaunch | null {
  if (builtEntry && existsSync(builtEntry)) return { execPath: process.execPath, args: [builtEntry] };
  const source = join(dir, 'mergeEvalChild.ts');
  const loader = join(dir, '..', '..', 'test-support', 'load-ts.cjs');
  if (existsSync(source) && existsSync(loader)) return { execPath: process.execPath, args: ['-e', `require(${JSON.stringify(loader)})(${JSON.stringify(source)});`] };
  return null;
}

/** One long-lived evaluation child. Requests are answered in order; a child that dies rejects what it held and the
 *  next request forks a fresh one. The child is unref'd while idle so it never keeps Camp (or a test) alive. */
export class MergeEvalHost {
  private child: ChildProcess | null = null;
  private seq = 0;
  private readonly waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(private readonly launch: () => MergeEvalLaunch | null = () => defaultMergeEvalLaunch()) {}

  /** False when there is no child entry to run: the caller evaluates in place. */
  available(): boolean {
    return !!this.child || !!this.launch();
  }

  ffMerge(input: FfMergeInput): Promise<FfMergeEval> {
    return this.request({ op: 'ffMerge', input }) as Promise<FfMergeEval>;
  }

  prepareSuite(input: PrepareSuiteInput): Promise<CampSuitePlan | CampSuiteEvidence> {
    return this.request({ op: 'prepareSuite', input }) as Promise<CampSuitePlan | CampSuiteEvidence>;
  }

  async preflight(options: PreflightOptions): Promise<PreflightResult> {
    const { onSuiteFlake, ...input } = options;
    const { result, flakes } = await this.request({ op: 'preflight', input }) as { result: PreflightResult; flakes: { file: string; test: string }[] };
    for (const f of flakes) onSuiteFlake?.(f);
    return result;
  }

  private request(req: DistributiveOmit<MergeEvalRequest, 'id'>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const child = this.ensureChild();
      if (!child) { reject(new Error('merge evaluation child entry not found')); return; }
      const id = ++this.seq;
      this.waiting.set(id, { resolve, reject });
      this.hold(child, true);
      child.send({ id, ...req } as MergeEvalRequest, (e) => {
        if (!e) return;
        this.waiting.delete(id);
        reject(e);
      });
    });
  }

  private ensureChild(): ChildProcess | null {
    if (this.child) return this.child;
    const launch = this.launch();
    if (!launch) return null;
    const child = spawn(launch.execPath, launch.args, {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
    child.on('message', (reply: MergeEvalReply) => {
      const w = this.waiting.get(reply?.id);
      if (!w) return;
      this.waiting.delete(reply.id);
      if (reply.ok) w.resolve(reply.value);
      else w.reject(new Error(reply.error));
      if (this.waiting.size === 0) this.hold(child, false);
    });
    const gone = (why: string): void => {
      if (this.child !== child) return;
      this.child = null;
      this.failAll(new Error(`merge evaluation child ${why}`));
    };
    child.once('error', (e) => gone(`failed: ${e.message}`));
    child.once('exit', (code, signal) => gone(`exited (${signal ?? code})`));
    this.child = child;
    return child;
  }

  /** A busy child keeps the event loop alive until it answers; an idle one does not. */
  private hold(child: ChildProcess, busy: boolean): void {
    const channel = child.channel as { ref?: () => void; unref?: () => void } | undefined;
    if (busy) { child.ref(); channel?.ref?.(); } else { child.unref(); channel?.unref?.(); }
  }

  private failAll(e: Error): void {
    const all = [...this.waiting.values()];
    this.waiting.clear();
    for (const w of all) w.reject(e);
  }
}
