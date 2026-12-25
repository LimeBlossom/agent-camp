import { DRAIN_POLL_MS, type PriorWaits, waitForGate } from './restartResume';
import type { RestartPhase } from '../shared/restartPendingStatus';

// Card task-20261224124135-914: one restart request at a time, in three phases. Work goes on until the last one.
//   gate    the merge test in flight ends at its lane's own bound; the lanes are held, so no other starts
//   settle  merges, builds and spawns already under way finish; the restart marker refuses new merges
//   tools   turns, spawns and card starts are held for the wrap-up and the tool drain, then Camp quits

type Outcome = { ok: true } | { ok: false; error: string };
export interface PendingRestart { by: string; phase: RestartPhase }
export type RestartRequestResult = { ok: true; phase: RestartPhase; joined?: true } | { ok: false; error: string };

export interface CampRestartDeps {
  /** What a restart needs of the installed build. */
  precheck: () => Outcome;
  /** What refuses an unforced restart at the request; the requester itself never counts as mid-step. */
  blockers: (by: string) => string[];
  /** Holds the suite lanes, so no new gate starts. */
  hold: () => void;
  release: () => void;
  /** The oldest suite lane gate in flight, or null. */
  gate: () => unknown;
  /** Refuses new merges until the returned function runs. */
  takeMarker: () => () => void;
  /** Merges, builds and spawns under way: a restart waits for each to finish. */
  settling: () => string[];
  /** The live agents the restart can resume in place. */
  resumable: () => Set<string>;
  /** Holds turns and starts the wrap-up; complete() runs when it ends. */
  startWrapUp: (resumable: Set<string>) => Outcome;
  /** Ends the wrap-up of a restart that was cancelled or failed, and gives the floor its turns back. */
  endWrapUp: () => void;
  drainTools: (startedAtMs: number, isCancelled: () => boolean, waited: PriorWaits) => Promise<{ cancelled?: boolean }>;
  /** Starts the watchdog and quits. */
  fire: (isCancelled: () => boolean) => Promise<Outcome>;
  shutdownPending: () => boolean;
  externalPending: () => boolean;
  publish: (state: PendingRestart | null) => void;
  log: (row: Record<string, unknown>) => void;
  mailBoss: (subject: string, body: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface CampRestarts {
  request(by: string, opts?: { force?: boolean }): Promise<RestartRequestResult>;
  /** The wrap-up ended: drain the tool calls and quit. */
  complete(): Promise<Outcome>;
  /** False when no restart is pending. */
  cancel(by: string, reason: string): boolean;
  current(): PendingRestart | null;
}

/** Why a shutdown request is refused while a restart waits, or null. */
export function shutdownRefusal(pending: { restart: PendingRestart | null; external: boolean }): string | null {
  if (pending.restart) return `A Camp restart by ${pending.restart.by} is pending: cancel it first.`;
  return pending.external ? 'An install restart (tools/camp-restart) is pending.' : null;
}

interface Run extends PendingRestart {
  force: boolean; over: boolean; held: boolean; dropMarker: (() => void) | null; wrapping: boolean;
  toolsAtMs: number; waited: PriorWaits;
}

const CANCELLED: { ok: false; error: string } = { ok: false, error: 'Camp restart cancelled.' };

export function createCampRestarts(deps: CampRestartDeps): CampRestarts {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let run: Run | null = null;

  const enter = (r: Run, phase: RestartPhase): void => {
    r.phase = phase;
    deps.publish({ by: r.by, phase });
  };
  /** Ends a run and gives back exactly what it took. */
  const end = (r: Run): void => {
    r.over = true;
    if (run === r) run = null;
    const undo = [
      r.wrapping && deps.endWrapUp, r.dropMarker, r.held && deps.release, () => deps.publish(null)
    ];
    r.wrapping = r.held = false;
    r.dropMarker = null;
    for (const step of undo) {
      if (!step) continue;
      try { step(); } catch (error) { console.error('[restart] cleanup:', error); }
    }
  };
  const fail = (r: Run, error: string): Outcome => {
    if (r.over) return CANCELLED;
    end(r);
    deps.log({ kind: 'restart-aborted', by: r.by, error });
    deps.mailBoss('Camp restart stopped', `${error} Work goes on. Request the restart again when this is clear.`);
    return { ok: false, error };
  };

  /** From the request to the start of the wrap-up. Every await is followed by a check that the run is still the one asked for. */
  const advance = async (r: Run): Promise<void> => {
    // The hold starts on the next turn of the event loop, so a job whose lane link already fired still starts.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (r.over) return;
    deps.hold();
    r.held = true;
    const gate = await waitForGate({ gate: deps.gate, isCancelled: () => r.over, now, sleep });
    if (r.over) return;
    r.waited.gateWaitMs = gate.gateWaitMs;
    enter(r, 'settle');
    const settleAtMs = now();
    r.dropMarker = deps.takeMarker();
    while (!r.force && deps.settling().length) {
      await sleep(DRAIN_POLL_MS);
      if (r.over) return;
    }
    r.waited.settleMs = now() - settleAtMs;
    r.toolsAtMs = now();
    enter(r, 'tools');
    r.wrapping = true;
    const started = deps.startWrapUp(deps.resumable());
    if (!started.ok) fail(r, started.error);
  };

  const joined = (by: string, phase: RestartPhase): RestartRequestResult => {
    deps.log({ kind: 'restart-joined', by, phase });
    return { ok: true, joined: true, phase };
  };

  return {
    async request(by, opts = {}) {
      if (deps.externalPending()) return joined(by, 'gate');
      if (run) return joined(by, run.phase);
      if (deps.shutdownPending()) return { ok: false, error: 'A Camp shutdown is pending: cancel it first.' };
      const precheck = deps.precheck();
      if (!precheck.ok) return precheck;
      const blockers = opts.force ? [] : deps.blockers(by);
      if (blockers.length) return { ok: false, error: blockers.join(' ') };
      const r: Run = {
        by, phase: 'gate', force: !!opts.force, over: false, held: false, dropMarker: null, wrapping: false,
        toolsAtMs: 0, waited: { gateWaitMs: 0, settleMs: 0 }
      };
      run = r;
      enter(r, 'gate');
      void advance(r).catch((error) => { fail(r, String(error)); });
      return { ok: true, phase: 'gate' };
    },
    async complete() {
      const r = run;
      if (!r) return CANCELLED;
      try {
        const late = r.force ? [] : deps.settling();
        if (late.length) return fail(r, late.join(' '));
        const drained = await deps.drainTools(r.toolsAtMs, () => r.over, r.waited);
        if (r.over || drained.cancelled) return fail(r, CANCELLED.error);
        const fired = await deps.fire(() => r.over);
        // A quit keeps the lanes and the turns held: the process is going away.
        return fired.ok ? fired : fail(r, fired.error);
      } catch (error) {
        return fail(r, String(error));
      }
    },
    cancel(by, reason) {
      const r = run;
      if (!r) return false;
      end(r);
      deps.log({ kind: 'restart-cancelled', by, reason, phase: r.phase });
      deps.mailBoss('Camp restart cancelled', `Cancelled by ${by}: ${reason}. Work goes on.`);
      return true;
    },
    current: () => run && { by: run.by, phase: run.phase }
  };
}
