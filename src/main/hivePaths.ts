// HiveManager: hive root, agent dir, socket, shim and node launcher paths.
// Each function is a HiveManager method moved verbatim (card 920); the class keeps a one-line delegate, so call it as this.name().
import type { HiveManager } from './hive';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { writeIfChangedIn } from './hiveTypes';

// — paths —
export function root(this: HiveManager): string | null {
  const memo = this.passMemo;
  if (memo && memo.root !== undefined) return memo.root;
  const home = this.getHome();
  const root = home ? join(home, 'hive') : null;
  if (memo) memo.root = root;
  return root;
}

export function agentDir(this: HiveManager, id: string): string {
  return join(this.root()!, 'agents', id);
}

/** IPC endpoint the cth-hook shim talks to (Phase 1 autonomy).
 *  On POSIX this is a Unix-domain socket file under the hive root. On Windows,
 *  Node's `net` IPC uses named pipes (a flat `\\.\pipe\` namespace, not the
 *  filesystem), so a raw file path fails to bind with EACCES — derive a stable,
 *  per-root pipe name instead. Both the server (`listen`) and the shim
 *  (`createConnection`) read this same value, so they stay in sync. */
export function sockPath(this: HiveManager): string | null {
  const root = this.root();
  if (!root) return null;
  if (process.platform === 'win32') {
    const id = createHash('sha1').update(root).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\munder-difflin-${id}`;
  }
  return join(root, 'hooks.sock');
}

export function shimPath(this: HiveManager): string | null {
  const root = this.root();
  return root ? join(root, 'bin', 'cth-hook.cjs') : null;
}

/** The proxy-bridge sidecar (qwen). Pure-Node loopback reverse-proxy that
 *  observes a hookless CLI's LLM traffic and synthesizes the same HIVE_SOCK
 *  payloads the hook shims emit. Written in ensureHive alongside cth-hook.cjs. */
export function proxyShimPath(this: HiveManager): string | null {
  const root = this.root();
  return root ? join(root, 'bin', 'hive-proxy.cjs') : null;
}

/**
 * The BUNDLED-NODE launcher: `<root>/bin/hive-node` (POSIX) / `hive-node.cmd`
 * (Windows). Every `.cjs` shim in the hive is executed through it.
 *
 * Why it exists: hooks are run by the agent CLI through a plain
 * `/bin/sh -c` with a bare `PATH=/usr/bin:/bin:/usr/sbin:/sbin`. A user whose
 * node comes from nvm (PATH set only by an interactive login shell) has NO node
 * there, so a hook written as `node "<shim>"` exits **127 — command not found**
 * and every payload is silently lost: no live status, no Stop→inbox drain, no
 * session ids. Electron's own binary IS a full Node runtime under
 * `ELECTRON_RUN_AS_NODE=1`, and it is guaranteed present (it is us).
 *
 * A wrapper SCRIPT rather than an inline `ELECTRON_RUN_AS_NODE=1 "<exe>" …`
 * prefix because that prefix is POSIX-sh syntax — it is a hard error under
 * cmd.exe, which is what runs hook commands on Windows. The wrapper also gives
 * agents a `$HIVE_NODE` they can invoke directly (running the Electron binary
 * WITHOUT the env var would launch a second app window, not a script).
 *
 * Rewritten on every bootstrap, so an app update/move re-bakes execPath.
 */
export function nodeLauncherPath(this: HiveManager): string | null {
  const root = this.root();
  if (!root) return null;
  return join(root, 'bin', process.platform === 'win32' ? 'hive-node.cmd' : 'hive-node');
}

/** Write the launcher described above. Best-effort: on failure callers fall
 *  back to bare `node`, i.e. exactly the pre-fix behavior. */
export function writeNodeLauncher(this: HiveManager): void {
  const p = this.nodeLauncherPath();
  if (!p) return;
  try {
    if (process.platform === 'win32') {
      writeIfChangedIn(this.store, p, `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" %*\r\n`);
    } else {
      // The AppImage mount vanishes when the app quits, but agy's hooks live in the user's
      // global ~/.gemini config and keep calling this; exiting 0 then keeps the user's own
      // agy usable instead of failing every tool call on a 127.
      writeIfChangedIn(this.store, p, `#!/bin/sh\nEXE="${process.execPath}"\n[ -x "$EXE" ] || exit 0\nELECTRON_RUN_AS_NODE=1 exec "$EXE" "$@"\n`);
      this.store.chmod(p, 0o755);
    }
  } catch (e) {
    console.error('[hive] writeNodeLauncher failed:', e);
  }
}

/** The launcher path if it is actually on disk, else null (→ callers fall back
 *  to bare `node`, i.e. exactly the pre-fix behavior — never worse than before). */
export function nodeLauncher(this: HiveManager): string | null {
  const p = this.nodeLauncherPath();
  return p && this.store.exists(p) ? p : null;
}

/** The ABSOLUTE bundled-node command to BAKE into any text an agent is expected
 *  to run (`<launcher> <script> …`), falling back to bare `node`.
 *
 *  Exactly the value of the agent's `HIVE_NODE` env var — but agent-facing text
 *  must never spell it as `$HIVE_NODE`: that is POSIX shell syntax. A Windows
 *  agent runs its commands through cmd.exe/PowerShell, where `$HIVE_NODE`
 *  expands to NOTHING (cmd) or to an undefined variable (PowerShell), so every
 *  such instruction is dead on arrival there. The absolute path is correct on
 *  every platform and needs no expansion at all. */
export function nodeCommand(this: HiveManager): string {
  return this.nodeLauncher() ?? 'node';
}

/** Pichu's id while it is on the roster and not archived; null sends dispatcher mail to Pikachu. */
export function dispatcherId(this: HiveManager): string | null {
  const agents = this.registry().agents ?? {};
  const hit = Object.values(agents).find((a) => a?.isDispatcher && !a.archived);
  return hit?.id ?? null;
}
