/**
 * Boss-review waits that have sat too long (card 2256). The heartbeat digest names a
 * card once when its `review.requestedAt` is older than STALE_REVIEW_HOURS; the ids
 * already named live in a file under the hive root, so no later beat (or restart)
 * repeats them. A card that leaves review and returns with a new requestedAt is
 * named again.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const STALE_REVIEW_HOURS = 12;
export const STALE_REVIEW_SEEN_FILE = 'stale-review-surfaced.json';
const HOUR_MS = 3_600_000;

type Raw = Record<string, unknown>;
const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);

/** Open cards whose boss-review wait is older than the threshold, as id -> requestedAt. */
export function staleReviewWaits(tasks: readonly unknown[], nowMs: number, hours = STALE_REVIEW_HOURS): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of tasks) {
    if (!isRaw(c) || typeof c.id !== 'string' || c.status === 'done' || !isRaw(c.review)) continue;
    const at = c.review.requestedAt;
    if (typeof at !== 'string') continue;
    const ms = Date.parse(at);
    if (Number.isFinite(ms) && nowMs - ms > hours * HOUR_MS) out[c.id] = at;
  }
  return out;
}

/** Ids stale now and not yet named; records them as named. Forgets cards no longer stale. */
export function takeNewStaleReviews(root: string, tasks: readonly unknown[], nowMs: number): string[] {
  const path = join(root, STALE_REVIEW_SEEN_FILE);
  let seen: Record<string, string> = {};
  try {
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      if (isRaw(raw)) seen = raw as Record<string, string>;
    }
  } catch { /* unreadable: treat as nothing seen */ }
  const stale = staleReviewWaits(tasks, nowMs);
  const fresh = Object.keys(stale).filter((id) => seen[id] !== stale[id]);
  if (fresh.length || Object.keys(seen).some((id) => !(id in stale))) {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(stale));
    renameSync(tmp, path);
  }
  return fresh;
}
