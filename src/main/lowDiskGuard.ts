import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MESSAGE_SLOT, freeGbOf, lowDiskSettings } from '../shared/lowDisk';

// Watches free space on the drive the checkouts live on. Below the first limit it clears idle Unity caches early;
// below the second it opens a crossing: new Unity checkouts wait (lowDiskHold) and Lime gets one alert.

export const LOW_DISK_FILE = 'low-disk.json';
/** A crossing closes this far above the limit, so hovering at it is one crossing and one alert. */
const RECOVERY_GB = 10;
const SEND_TIMEOUT_MS = 60_000;
const MINUTE_MS = 60_000;

interface Crossing { level: 'hold'; crossing: string; alerted: boolean; fallbackSent: boolean; since: string }
type Stored = { level: 'ok' } | Crossing;

export interface LowDiskDeps { settings: () => unknown; readFree: () => number }
export interface LowDiskHold { freeGb: number; limitGb: number }

export function freeBytesOn(dir: string): number { const s = statfsSync(dir); return s.bavail * s.bsize; }

function readStored(hiveRoot: string): Stored {
  try {
    const s = JSON.parse(readFileSync(join(hiveRoot, LOW_DISK_FILE), 'utf8')) as Crossing | null;
    return s?.level === 'hold' && typeof s.crossing === 'string' ? s : { level: 'ok' };
  } catch { return { level: 'ok' }; }
}
function store(hiveRoot: string, s: Stored): void {
  const file = join(hiveRoot, LOW_DISK_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(s));
  renameSync(`${file}.tmp`, file);
}

/** Why a new Unity checkout must wait now, from a fresh reading; null when it may go ahead. An unreadable drive holds nothing. */
export function lowDiskHold(o: { hiveRoot: string; settings: unknown; readFree: () => number }): LowDiskHold | null {
  const s = lowDiskSettings(o.settings);
  const free = s.enabled ? freeGbOf(o.readFree) : null;
  if (free === null) return null;
  const limit = s.holdBelowGb + (readStored(o.hiveRoot).level === 'hold' ? RECOVERY_GB : 0);
  return free < limit ? { freeGb: Math.round(free), limitGb: s.holdBelowGb } : null;
}

/** Resolves when the command exits 0; rejects on any other end, a kill at `timeoutMs` included. */
export function runAlertCommand(argv: readonly string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), { timeout: timeoutMs, killSignal: 'SIGKILL' }, (e) => (e ? reject(e) : resolve()));
  });
}

export interface LowDiskGuardDeps extends LowDiskDeps {
  hiveRoot: () => string | null;
  /** One cache pass off the main thread; null when the scan slot is busy. */
  runCaches: () => Promise<unknown>;
  runCommand?: (argv: string[], timeoutMs: number) => Promise<void>;
  notify: (title: string, body: string) => void;
  /** Throws when the inform was not accepted. */
  informBoss: (subject: string, body: string) => void;
  liftWaits: () => Promise<void>;
  log: (row: { kind: string } & Record<string, unknown>) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

export class LowDiskGuard {
  private pass: Promise<void> | null = null;
  private send: Promise<void> | null = null;
  private unreadable = false;
  /** A state the drive refused to store (it may be full). It stands in for the file until a write works, so a crossing keeps its id and flags. */
  private unsaved: { root: string; state: Stored } | null = null;
  /** The crossing already shown as a Notification; a retried Boss inform does not show it again. */
  private notified = '';
  constructor(private readonly deps: LowDiskGuardDeps) {}

  /** Checks now, then again checkMinutes after each check, a disabled guard included. */
  start(): void {
    void this.check().catch((e) => console.error('[low-disk] check failed:', e)).then(() => {
      (this.deps.setTimer ?? setTimeout)(() => this.start(), this.checkMinutes() * MINUTE_MS);
    });
  }

  /** The configured interval, or the default while the settings cannot be read: the timer must outlive a bad read. */
  private checkMinutes(): number {
    let raw: unknown;
    try { raw = this.deps.settings(); } catch { /* the default */ }
    return lowDiskSettings(raw).checkMinutes;
  }

  private read(root: string): Stored { return this.unsaved?.root === root ? this.unsaved.state : readStored(root); }
  private save(root: string, state: Stored): void {
    try { store(root, state); this.unsaved = null; } catch (e) {
      if (!this.unsaved) console.error('[low-disk] state not stored:', e);
      this.unsaved = { root, state };
    }
  }

  /** Resolves when no cache pass or alert this guard started is running. */
  async settled(): Promise<void> {
    while (this.pass || this.send) await Promise.all([this.pass, this.send]);
  }

  async check(): Promise<void> {
    const root = this.deps.hiveRoot();
    if (!root) return;
    const s = lowDiskSettings(this.deps.settings());
    if (this.unsaved) this.save(this.unsaved.root, this.unsaved.state);
    if (!s.enabled) {
      if (this.read(root).level === 'hold') this.save(root, { level: 'ok' });
    } else {
      const free = freeGbOf(this.deps.readFree);
      if (free === null) {
        if (!this.unreadable) this.deps.log({ kind: 'low-disk-unreadable' });
        this.unreadable = true;
      } else {
        this.unreadable = false;
        this.react(root, free, s);
      }
    }
    await this.deps.liftWaits();
  }

  private react(root: string, free: number, s: ReturnType<typeof lowDiskSettings>): void {
    let now = this.read(root);
    if (now.level === 'ok' && free < s.holdBelowGb) {
      now = { level: 'hold', crossing: randomUUID(), alerted: false, fallbackSent: false, since: new Date().toISOString() };
      this.save(root, now);
      this.deps.log({ kind: 'low-disk-hold', freeGb: Math.round(free), limitGb: s.holdBelowGb });
    } else if (now.level === 'hold' && free >= s.holdBelowGb + RECOVERY_GB) {
      now = { level: 'ok' };
      this.save(root, now);
      this.deps.log({ kind: 'low-disk-recovered', freeGb: Math.round(free) });
    }
    if (free < s.cacheBelowGb && !this.pass) {
      this.pass = this.deps.runCaches().then(() => {}, (e) => console.error('[low-disk] cache pass failed:', e)).finally(() => { this.pass = null; });
    }
    if (now.level === 'hold' && !now.alerted && !this.send) this.alert(root, now.crossing, Math.round(free), s);
  }

  private alert(root: string, crossing: string, freeGb: number, s: ReturnType<typeof lowDiskSettings>): void {
    const subject = `Low disk: ${freeGb} GB free`;
    const body = `${freeGb} GB free, under the ${s.holdBelowGb} GB limit. New Unity checkouts wait until space returns.`;
    if (!s.alertCommand) { if (this.fallback(root, crossing, subject, body)) this.mark(root, crossing, { alerted: true }); return; }
    const argv = s.alertCommand.map((a) => a.split(MESSAGE_SLOT).join(`Camp: ${body}`));
    this.send = (this.deps.runCommand ?? runAlertCommand)(argv, SEND_TIMEOUT_MS)
      .then(() => this.mark(root, crossing, { alerted: true }), () => { this.fallback(root, crossing, subject, body); })
      .catch((e) => console.error('[low-disk] alert failed:', e))
      .finally(() => { this.send = null; });
  }

  /** Notification and one Boss inform per crossing. True once the inform was accepted. */
  private fallback(root: string, crossing: string, subject: string, body: string): boolean {
    const now = this.read(root);
    if (now.level !== 'hold' || now.crossing !== crossing) return false;
    if (now.fallbackSent) return true;
    if (this.notified !== crossing) try { this.notified = crossing; this.deps.notify(subject, body); } catch (e) { console.error('[low-disk] notification failed:', e); }
    try { this.deps.informBoss(subject, body); } catch (e) { console.error('[low-disk] Boss inform failed:', e); return false; }
    this.mark(root, crossing, { fallbackSent: true });
    this.deps.log({ kind: 'low-disk-alert-fallback', crossing });
    return true;
  }

  /** Sets flags only while `crossing` is still the open one: a late send must not mark a newer crossing. */
  private mark(root: string, crossing: string, flags: Partial<Crossing>): void {
    const now = this.read(root);
    if (now.level === 'hold' && now.crossing === crossing) this.save(root, { ...now, ...flags });
  }
}
