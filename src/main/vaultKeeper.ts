import { readdirSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ENTRY_NAME = /^\d{8}T\d{6}Z-[a-z0-9-]+-[a-z0-9-]+\.md$/;
/** The three forms a keeper verdict takes, on an inbox entry and on a card's vault pass. */
export const KEEPER_VERDICT = 'written .+ [0-9a-f]{7,40}|known .+|cut .+';
const KEEPER_DISPOSITION = new RegExp('^keeper: (?:' + KEEPER_VERDICT + ')$', 'm');

/** The agent the hive's vault-inbox/KEEPER file names, or null when the hive has no keeper. */
export function keeperOf(hiveRoot: string): string | null {
  try { return readFileSync(join(hiveRoot, 'vault-inbox', 'KEEPER'), 'utf8').trim() || null; } catch { return null; }
}

function readDisposition(filedPath: string): { bytes: Buffer; disposition: string } | null {
  if (!lstatSync(filedPath).isFile()) return null;
  const bytes = readFileSync(filedPath);
  const disposition = bytes.toString('utf8').trimEnd().split(/\r?\n/).at(-1) ?? '';
  return KEEPER_DISPOSITION.test(disposition) ? { bytes, disposition } : null;
}

/**
 * Filing path: after the keeper has copied an entry to `.done/` and appended its disposition,
 * allow deletion of the pending original only when both files are regular files with identical
 * bytes before its appended disposition and `KEEPER` names this caller. Returns exact paths for AgentGuard's deleteFiles list;
 * it never grants a directory root or authorizes editing the filed copy.
 *
 * Supported retry when `.done/<name>` already exists with a keeper disposition:
 * remove the pending original (`rm <pending>`) instead of re-running `mv <pending> .done/`,
 * which would overwrite the `.done/` copy and strip its keeper disposition.
 */
export function verifiedKeeperOriginals(agentId: string, hiveRoot: string): string[] {
  const vault = join(hiveRoot, 'vault-inbox');
  if (keeperOf(hiveRoot) !== agentId) return [];

  let names: string[];
  try { names = readdirSync(vault); } catch { return []; }
  const authorized: string[] = [];
  for (const name of names) {
    if (!ENTRY_NAME.test(name)) continue;
    const pending = join(vault, name);
    const filed = join(vault, '.done', name);
    try {
      if (!lstatSync(pending).isFile()) continue;
      const original = readFileSync(pending);
      const copy = readDisposition(filed);
      if (!copy || !copy.bytes.subarray(0, original.length).equals(original)) continue;
      const suffix = copy.bytes.subarray(original.length).toString('utf8').trimEnd();
      if (!/^\nkeeper: /.test(suffix)) continue;
      authorized.push(pending);
    } catch { /* A missing, linked, or unreadable file is never authorized. */ }
  }
  return authorized;
}

/**
 * Verified filed copies in `vault-inbox/.done/` for currently pending entries that already carry
 * a final keeper disposition. Passed to AgentGuard's `noOverwriteFiles` so `mv` cannot overwrite
 * an existing `.done/` copy and strip its keeper disposition.
 */
export function protectedKeeperFiledCopies(hiveRoot: string): string[] {
  const vault = join(hiveRoot, 'vault-inbox');
  let names: string[];
  try { names = readdirSync(vault); } catch { return []; }
  const protectedPaths: string[] = [];
  for (const name of names) {
    if (!ENTRY_NAME.test(name)) continue;
    const filed = join(vault, '.done', name);
    try {
      if (readDisposition(filed)) protectedPaths.push(filed);
    } catch { /* A missing, linked, or unreadable file is ignored. */ }
  }
  return protectedPaths;
}
