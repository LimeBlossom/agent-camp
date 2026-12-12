import { readFileSync, statSync } from 'node:fs';
import { formatLocalClock, formatLocalStamp } from '../shared/localTime';

type ZoneReader = () => string | null | undefined;

let zoneReader: ZoneReader | null = null;
/** The zone read last, held until something that can change it says so: zone() runs on every
 *  hive.send, card note and handoff stamp, and a config read is a disk read plus migrations. */
let cached: { value: string | undefined } | null = null;
/** Env-path fallback (the Camp MCP server): the config file's mtime the cached zone came from. */
let cachedFileStamp: { path: string; mtimeMs: number; value: string | undefined } | null = null;

/** Registered by config.ts in the app. It is not imported here: config.ts loads electron, and the
 *  Camp MCP server must run under plain node or ELECTRON_RUN_AS_NODE without it (card camp-mcp-server-electron-crash-r2). */
export function setAgentTimeZoneReader(fn: ZoneReader | null): void {
  zoneReader = fn;
  cached = null;
}

/** Config was written or reloaded from disk: the next stamp reads the zone again. */
export function invalidateAgentTimeZone(): void {
  cached = null;
  cachedFileStamp = null;
}

function zoneFromFile(cfgPath: string): string | undefined {
  const mtimeMs = statSync(cfgPath).mtimeMs;
  if (cachedFileStamp && cachedFileStamp.path === cfgPath && cachedFileStamp.mtimeMs === mtimeMs) return cachedFileStamp.value;
  const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
  const value = parsed && typeof parsed === 'object' && typeof parsed.timeZone === 'string' ? parsed.timeZone : undefined;
  cachedFileStamp = { path: cfgPath, mtimeMs, value };
  return value;
}

function zone(): string | undefined {
  try {
    if (zoneReader) {
      if (!cached) cached = { value: zoneReader() ?? undefined };
      return cached.value;
    }
    const cfgPath = process.env.CAMP_CONFIG_PATH;
    if (!cfgPath) return undefined;
    return zoneFromFile(cfgPath);
  } catch { return undefined; }
}

/** "09:24 CST" in the configured zone (default: America/Chicago). */
export const agentClock = (input: number | string | Date): string => formatLocalClock(input, zone());
/** "2026-12-05 09:24 CST" in the configured zone. */
export const agentStamp = (input: number | string | Date): string => formatLocalStamp(input, zone());
