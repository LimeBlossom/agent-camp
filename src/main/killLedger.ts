import { spawnSync } from 'node:child_process';

/** Card 813: a worker's claude died on SIGTERM and no row said who sent it. Every Camp kill path records here. */
export interface KillRecord {
  ptyId: string;
  pid: number | undefined;
  caller: string;
  reason: string;
  at: number;
}

export interface KillWhy {
  caller: string;
  reason: string;
}

/** A kill older than this before the exit is not read as that exit's sender. */
export const KILL_ATTRIBUTION_WINDOW_MS = 30_000;
const LEDGER_MAX = 200;

export class KillLedger {
  private readonly rows: KillRecord[] = [];

  record(row: KillRecord): void {
    this.rows.push(row);
    if (this.rows.length > LEDGER_MAX) this.rows.splice(0, this.rows.length - LEDGER_MAX);
  }

  /** The newest kill of this pty within windowMs before now. */
  recent(ptyId: string, now: number, windowMs = KILL_ATTRIBUTION_WINDOW_MS): KillRecord | undefined {
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const r = this.rows[i];
      if (r.ptyId === ptyId && now - r.at <= windowMs) return r;
    }
    return undefined;
  }
}

export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  ageSec: number;
  comm: string;
}

export const SUSPECT_MAX_AGE_SEC = 120;
export const SUSPECT_CAP = 40;

/** Processes that could have sent the signal: members of the pty's group, and anything started within maxAgeSec. Linux has no sender info for a signal, so this is the closest record. */
export function suspectsFromPs(rows: readonly ProcRow[], o: { pgid?: number; maxAgeSec?: number; cap?: number } = {}): ProcRow[] {
  const maxAge = o.maxAgeSec ?? SUSPECT_MAX_AGE_SEC;
  const out = rows.filter((r) => r.ageSec <= maxAge || (o.pgid !== undefined && r.pgid === o.pgid));
  return out.slice(0, o.cap ?? SUSPECT_CAP);
}

export function sampleProcs(): ProcRow[] {
  if (process.platform === 'win32') return [];
  const r = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,etimes=,comm='], { encoding: 'utf8', timeout: 2_000 });
  if (r.error || r.status !== 0) return [];
  const out: ProcRow[] = [];
  for (const line of String(r.stdout ?? '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/);
    if (m) out.push({ pid: +m[1], ppid: +m[2], pgid: +m[3], ageSec: +m[4], comm: m[5] });
  }
  return out;
}
