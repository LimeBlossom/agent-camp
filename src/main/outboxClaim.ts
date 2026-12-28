// Who owns a queued outbox file: Camp (claimOutboxFile) or the tool that wrote it (withdrawOutboxFile). Both rename the
// same outbox entry, so exactly one of them wins. A claimed file waits in outbox/.claimed until its work is on disk;
// one still there when Camp starts goes back to the outbox (recoverClaimedFiles) and is applied then.
import { renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { HiveStore } from './hiveSeams';

export const CLAIMED_DIR = '.claimed';
/** Not .json: neither the router nor the recovery picks up a withdrawn file whose delete failed. */
const WITHDRAWN_SUFFIX = '.withdrawn';

/** A claimed file whose edit is applied in memory and waits for the ledger write before it is archived. */
export interface AppliedClaim { claimed: string; archived: string; from: string }

type ClaimLog = { appendLog(entry: Record<string, unknown>): void; store: Pick<HiveStore, 'rename' | 'remove'> };

/** Takes the file for Camp and returns its new path, or null when the tool withdrew it first. */
export function claimOutboxFile(store: Pick<HiveStore, 'exists' | 'mkdirp' | 'rename'>, full: string): string | null {
  const dir = join(dirname(full), CLAIMED_DIR);
  store.mkdirp(dir);
  const claimed = join(dir, basename(full));
  try {
    store.rename(full, claimed);
    return claimed;
  } catch (e) {
    if (!store.exists(full)) return null;
    throw e;
  }
}

/** Takes the file back for the tool that queued it. False: Camp may still apply it, so the caller must not call it withdrawn. */
export function withdrawOutboxFile(file: string): boolean {
  const mine = file + WITHDRAWN_SUFFIX;
  try { renameSync(file, mine); } catch { return false; }
  try { unlinkSync(mine); } catch { /* no longer .json, so nothing routes it */ }
  return true;
}

/** Moves a finished claim to .sent. One that cannot move is deleted, or the next start would apply it again. */
export function archiveClaim(mgr: ClaimLog, c: AppliedClaim): void {
  try { mgr.store.rename(c.claimed, c.archived); } catch (e) {
    mgr.appendLog({ kind: 'outbox-archive-failed', from: c.from, file: basename(c.claimed), reason: e instanceof Error ? e.message : String(e) });
    try { mgr.store.remove(c.claimed); } catch { /* the row above names the file */ }
  }
}

/** Queues a claim again after its ledger write failed. Not under the name the tool queued, so the tool can no longer
 *  withdraw an edit Camp has worked; the suffix keeps the order. One that cannot move stays claimed for the next start. */
export function returnClaim(mgr: ClaimLog, c: AppliedClaim): void {
  const name = basename(c.claimed).replace(/(\.taken)?\.json$/, '.taken.json');
  try { mgr.store.rename(c.claimed, join(dirname(dirname(c.claimed)), name)); } catch (e) {
    mgr.appendLog({ kind: 'outbox-return-failed', from: c.from, file: basename(c.claimed), reason: e instanceof Error ? e.message : String(e) });
  }
}

/** Puts every file a stopped Camp had claimed and not archived back in its outbox, under its own name so the order holds. */
export function recoverClaimedFiles(store: Pick<HiveStore, 'readdir' | 'rename'>, agentsDir: string): Array<{ from: string; file: string; error?: string }> {
  const out: Array<{ from: string; file: string; error?: string }> = [];
  for (const from of store.readdir(agentsDir)) {
    const outbox = join(agentsDir, from, 'outbox');
    for (const file of store.readdir(join(outbox, CLAIMED_DIR))) {
      if (!file.endsWith('.json')) continue;
      try {
        store.rename(join(outbox, CLAIMED_DIR, file), join(outbox, file));
        out.push({ from, file });
      } catch (e) { out.push({ from, file, error: e instanceof Error ? e.message : String(e) }); }
    }
  }
  return out;
}
