// The app's side of the autobuild start check (tools/camp-start-check.cjs): in a checked start, CAMP_START_CHECK
// names the file the one answer goes to. Unset in a normal Camp, where every call here does nothing.
import { writeFileSync } from 'node:fs';

export function createStartCheck(file: string | undefined = process.env.CAMP_START_CHECK) {
  let host = false;
  let page = false;
  const answer = (line: string): void => {
    if (!file) return;
    // wx: the first answer wins, so a boot error is never overwritten by a later pass.
    try { writeFileSync(file, line + '\n', { flag: 'wx' }); } catch { /* already answered */ }
  };
  const passWhenUp = (): void => { if (host && page) answer('ok'); };
  return {
    hostReady(): void { host = true; passWhenUp(); },
    pageLoaded(): void { page = true; passWhenUp(); },
    fail(reason: unknown): void { answer('fail ' + String(reason instanceof Error ? reason.stack ?? reason.message : reason)); }
  };
}
