/**
 * Boss-review waits that have sat too long (card 2256). The heartbeat digest names a
 * card when its `review.requestedAt` is older than STALE_REVIEW_HOURS, then again every
 * STALE_REVIEW_REPEAT_HOURS while the same wait stands, so a wait the Boss skipped once
 * is not lost. When each card was last named lives in a file under the hive root, so a
 * restart does not repeat it early. A new requestedAt is named as soon as it is stale.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const STALE_REVIEW_HOURS = 12;
export const STALE_REVIEW_REPEAT_HOURS = 24;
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

type Named = { requestedAt: string; namedAt: number };

/** Ids stale now that are unnamed for this wait or were last named STALE_REVIEW_REPEAT_HOURS ago; records them as named. Forgets cards no longer stale. */
export function takeNewStaleReviews(root: string, tasks: readonly unknown[], nowMs: number): string[] {
  const path = join(root, STALE_REVIEW_SEEN_FILE);
  let seen: Record<string, Named> = {};
  try {
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      if (isRaw(raw)) {
        for (const [id, v] of Object.entries(raw)) {
          // A bare requestedAt string is the file from before repeats: it counts as named long ago, so it repeats now.
          if (typeof v === 'string') seen[id] = { requestedAt: v, namedAt: 0 };
          else if (isRaw(v) && typeof v.requestedAt === 'string' && typeof v.namedAt === 'number') seen[id] = { requestedAt: v.requestedAt, namedAt: v.namedAt };
        }
      }
    }
  } catch { /* unreadable: treat as nothing seen */ }
  const stale = staleReviewWaits(tasks, nowMs);
  const due = Object.keys(stale).filter((id) => seen[id]?.requestedAt !== stale[id] || nowMs - seen[id].namedAt >= STALE_REVIEW_REPEAT_HOURS * HOUR_MS);
  if (due.length || Object.keys(seen).some((id) => !(id in stale))) {
    const next: Record<string, Named> = {};
    for (const id of Object.keys(stale)) next[id] = due.includes(id) ? { requestedAt: stale[id], namedAt: nowMs } : seen[id];
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(next));
    renameSync(tmp, path);
  }
  return due;
}
