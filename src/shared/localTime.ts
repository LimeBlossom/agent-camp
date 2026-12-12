/** The one formatter for every time Camp hands an agent as text. Storage stays ISO UTC;
 *  only the rendering moves to Lime's zone, so agents repeat local times without converting. */

/** Lime's zone: used when none is configured (or the configured name is bogus), never the machine's, which is UTC inside an agent jail. */
export const DEFAULT_TIME_ZONE = 'America/Chicago';

export function resolveTimeZone(configured?: unknown): string {
  if (typeof configured === 'string' && configured.trim()) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: configured.trim() });
      return configured.trim();
    } catch { /* fall through to the default zone */ }
  }
  return DEFAULT_TIME_ZONE;
}

function parts(input: number | string | Date, zone?: string): Record<string, string> | null {
  const ms = input instanceof Date ? input.getTime() : typeof input === 'number' ? input : Date.parse(input);
  if (!Number.isFinite(ms)) return null;
  const out: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat('en-US', {
    timeZone: resolveTimeZone(zone), hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
  }).formatToParts(ms)) out[p.type] = p.value;
  return out;
}

/** "09:24 CST". An unparseable input comes back as given. */
export function formatLocalClock(input: number | string | Date, zone?: string): string {
  const p = parts(input, zone);
  return p ? `${p.hour}:${p.minute} ${p.timeZoneName}` : String(input);
}

/** "2026-12-05 09:24 CST". An unparseable input comes back as given. */
export function formatLocalStamp(input: number | string | Date, zone?: string): string {
  const p = parts(input, zone);
  return p ? `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.timeZoneName}` : String(input);
}
