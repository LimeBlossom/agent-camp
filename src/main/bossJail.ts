/**
 * The Boss's jail (card 2449). The Boss always runs in its own network namespace, and its
 * only way out is the jail proxy with this Boss-only allowlist: the provider API and Lime's
 * config.bossNetAllow (exact hosts). github.com is not on it (card 2506): pushes go through Camp
 * main (bossPush.ts). Card netAllow, netAllowDefault,
 * jailLoopbackPorts and HIVE_GUARD_OVERRIDE never reach it. Only Lime turns it off, with
 * config.bossJailEmergencyOff.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROVIDER_NET_HOSTS, quietDenied, type JailProxyDenyDetails } from './agentJail';
import { gitDirsOf } from './gitDirs';

const GITHUB = 'github.com';

/** A deny entry keeps this much of the Boss's in-flight command. */
const DENY_COMMAND_MAX_CHARS = 500;

/** True unless Lime set the emergency escape to a real boolean true. The environment is ignored. */
export function bossJailOn(cfg: { bossJailEmergencyOff?: unknown } | null | undefined): boolean {
  return cfg?.bossJailEmergencyOff !== true;
}

/** The lowercased owner of a github.com remote (https, ssh:// or scp form); null for any other remote. */
export function githubOwnerOf(remote: string): string | null {
  const s = remote.trim();
  let host: string;
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      host = u.hostname;
      path = u.pathname;
    } catch { return null; }
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(s);
    if (!scp) return null;
    host = scp[1];
    path = scp[2];
  }
  if (host.toLowerCase().replace(/\.$/, '') !== GITHUB) return null;
  const owner = path.replace(/^\/+/, '').split('/')[0];
  return owner ? owner.toLowerCase() : null;
}

/** The Boss allowlist. An entry starting with "=" matches that host only (netAllow.hostAllowed). */
export function bossNetHosts(o: { provider: string; remotes: readonly string[]; owners: readonly string[]; extra: unknown }): string[] {
  const out = [...(PROVIDER_NET_HOSTS[o.provider] ?? [])];
  for (const h of Array.isArray(o.extra) ? o.extra : []) {
    if (typeof h !== 'string') continue;
    const e = h.trim().toLowerCase().replace(/^=+/, '');
    if (e) out.push('=' + e);
  }
  return [...new Set(out)];
}

/** The url and pushurl of each remote in a repo's git config, read from the file. */
export function gitRemoteUrls(repo: string): string[] {
  const out: string[] = [];
  for (const g of gitDirsOf(repo)) {
    // A linked worktree's own git dir: its common dir, listed too, holds the config.
    if (existsSync(join(g, 'commondir'))) continue;
    let text: string;
    try { text = readFileSync(join(g, 'config'), 'utf8'); } catch { continue; }
    let inRemote = false;
    for (const line of text.split(/\r?\n/)) {
      const section = /^\s*\[\s*([^\]\s"]+)/.exec(line);
      if (section) { inRemote = section[1].toLowerCase() === 'remote'; continue; }
      const kv = inRemote ? /^\s*(?:url|pushurl)\s*=\s*(.+?)\s*$/i.exec(line) : null;
      if (kv) out.push(kv[1].replace(/^"(.*)"$/, '$1'));
    }
  }
  return out;
}

/** Loopback ports the Boss jail forwards: Camp's OTLP collector only. */
export function bossLoopbackPorts(otelEndpoint: string | null | undefined): number[] {
  if (!otelEndpoint) return [];
  try {
    const u = new URL(otelEndpoint);
    const port = Number(u.port);
    return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && port > 0 ? [port] : [];
  } catch { return []; }
}

/** The spawn error when the Boss cannot be jailed. */
export function bossJailRefusal(why: string): string {
  return `Boss sandbox: ${why}. Camp will not start the Boss unjailed. Emergency only: Lime sets bossJailEmergencyOff true in config.json.`;
}

export interface BossNetDeny {
  kind: 'boss-net-deny';
  agentId: string;
  host: string;
  port: number;
  method: string;
  /** The Boss's tool call in flight (its last PreToolUse), or null. */
  command: string | null;
  /** Routine telemetry the CLI dials on its own. */
  quiet?: true;
}

/** The allow and onDeny hooks of the Boss's jail proxy. `hosts` is read per request. */
export function bossProxyHooks(o: {
  agentId: string;
  provider: string;
  hosts: () => readonly string[];
  command: () => string | null | undefined;
  log: (entry: BossNetDeny) => void;
}): { allow: () => readonly string[]; onDeny: (host: string, details: JailProxyDenyDetails) => void } {
  return {
    allow: () => o.hosts(),
    onDeny: (host, details) => {
      const command = o.command();
      o.log({
        kind: 'boss-net-deny',
        agentId: o.agentId,
        host,
        port: details.port,
        method: details.method,
        command: typeof command === 'string' ? command.slice(0, DENY_COMMAND_MAX_CHARS) : null,
        ...(quietDenied(o.provider, host) ? { quiet: true as const } : {})
      });
    }
  };
}
