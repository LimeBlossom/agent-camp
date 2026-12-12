import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

const STEAM_GAME_UNIT_RE = /^app-steam-app.*\.scope$/;
const SYSTEMD_UNIT_SIGNAL_RE = /org\.freedesktop\.systemd1\.Manager\.(UnitNew|UnitRemoved)\s+\('([^']+)'/;

export interface SystemdUnitSignal {
  signal: 'UnitNew' | 'UnitRemoved';
  unit: string;
}

export interface MonitorChild extends EventEmitter {
  stdout: EventEmitter | null;
  stderr: EventEmitter | null;
  kill(signal?: NodeJS.Signals | number): boolean | void;
}

export interface GamingModeMonitorOptions {
  platform?: NodeJS.Platform;
  spawnMonitor?: () => MonitorChild;
  queryActive?: () => Promise<boolean>;
  onChange?: (active: boolean) => void;
  restartDelayMs?: number;
  /** Asks systemd to emit Manager signals to this bus client; without it UnitNew/UnitRemoved may never arrive. */
  subscribe?: () => Promise<void>;
}

export interface GamingModeMonitor {
  start(): void;
  stop(): void;
  isActive(): boolean;
}

/** True only for systemd scopes spawned for Steam games (`app-steam-app*.scope`). */
export function isSteamGameUnit(unit: string): boolean {
  return STEAM_GAME_UNIT_RE.test(unit);
}

/** Parse one line of `gdbus monitor` output for Manager UnitNew / UnitRemoved signals. */
export function parseSystemdUnitSignal(line: string): SystemdUnitSignal | null {
  const m = SYSTEMD_UNIT_SIGNAL_RE.exec(line);
  if (!m) return null;
  return { signal: m[1] as 'UnitNew' | 'UnitRemoved', unit: m[2] };
}

/** True when `systemctl --user list-units` output includes an active or activating Steam game scope. */
export function hasActiveSteamGame(listUnitsOutput: string): boolean {
  for (const raw of listUnitsOutput.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (cols.length >= 3 && isSteamGameUnit(cols[0]) && (cols[2] === 'active' || cols[2] === 'activating')) {
      return true;
    }
  }
  return false;
}

function defaultQueryActive(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile(
      'systemctl',
      ['--user', 'list-units', '--type=scope', '--state=active,activating', '--no-legend', '--plain', '--no-pager', 'app-steam-app*.scope'],
      { timeout: 5000, maxBuffer: 512 * 1024 },
      (err, stdout) => {
        if (err) { reject(err); return; }
        resolve(hasActiveSteamGame(stdout));
      }
    );
  });
}

function defaultSubscribe(): Promise<void> {
  return new Promise((resolve) => {
    execFile(
      'gdbus',
      ['call', '--session', '--dest', 'org.freedesktop.systemd1', '--object-path', '/org/freedesktop/systemd1',
        '--method', 'org.freedesktop.systemd1.Manager.Subscribe'],
      { timeout: 5000 },
      () => resolve()
    );
  });
}

function defaultSpawnMonitor(): MonitorChild {
  return spawn(
    'gdbus',
    ['monitor', '--session', '--dest', 'org.freedesktop.systemd1', '--object-path', '/org/freedesktop/systemd1'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
}

/**
 * Event-driven monitor for Steam game scopes (`app-steam-app*.scope`), matching
 * `~/.local/bin/game-core-guard`. Subscribes to systemd user-manager D-Bus signals
 * via `gdbus monitor` (no polling) and verifies active units with `systemctl`.
 */
export function createGamingModeMonitor(opts: GamingModeMonitorOptions = {}): GamingModeMonitor {
  const platform = opts.platform ?? process.platform;
  const spawnMonitor = opts.spawnMonitor ?? defaultSpawnMonitor;
  const queryActive = opts.queryActive ?? defaultQueryActive;
  const subscribe = opts.subscribe ?? defaultSubscribe;
  const onChange = opts.onChange;
  const restartDelayMs = opts.restartDelayMs ?? 1000;

  let active = false;
  let started = false;
  let stopped = false;
  let child: MonitorChild | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshing = false;
  let refreshQueued = false;

  const refresh = async (): Promise<void> => {
    if (stopped) return;
    if (refreshing) {
      refreshQueued = true;
      return;
    }
    refreshing = true;
    try {
      do {
        refreshQueued = false;
        let next = active;
        try {
          next = await queryActive();
        } catch {
          next = active; // keep the previous state: a systemctl error must not end gaming mode mid-game
        }
        if (stopped) return;
        if (next !== active) {
          active = next;
          onChange?.(active);
        }
      } while (refreshQueued && !stopped);
    } finally {
      refreshing = false;
    }
  };

  const scheduleRestart = (): void => {
    if (stopped || restartTimer) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (!stopped) spawnAndWatch();
    }, restartDelayMs);
  };

  const spawnAndWatch = (): void => {
    if (stopped || platform !== 'linux') return;
    let proc: MonitorChild;
    try {
      proc = spawnMonitor();
    } catch {
      scheduleRestart();
      return;
    }
    child = proc;

    let buf = '';
    let settled = false;
    let missingBinary = false;
    const onExit = (): void => {
      if (settled) return;
      settled = true;
      if (child === proc) child = null;
      if (stopped) return;
      void refresh();
      if (!missingBinary) scheduleRestart();
    };

    proc.stdout?.on('data', (chunk: Buffer | string) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const sig = parseSystemdUnitSignal(line);
        if (sig && isSteamGameUnit(sig.unit)) void refresh();
      }
    });
    proc.on('error', (err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') missingBinary = true;
      onExit();
    });
    proc.on('close', onExit);

    // Subscribe first, then query, so a unit that starts in between is not missed.
    void (async () => {
      try { await subscribe(); } catch { /* best effort: the query below still reconciles */ }
      await refresh();
    })();
  };

  return {
    start(): void {
      if (platform !== 'linux' || started) return;
      started = true;
      stopped = false;
      spawnAndWatch();
    },

    stop(): void {
      stopped = true;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      if (child) {
        try { child.kill(); } catch { /* already gone */ }
        child = null;
      }
      started = false;
    },

    isActive(): boolean {
      return active;
    }
  };
}
