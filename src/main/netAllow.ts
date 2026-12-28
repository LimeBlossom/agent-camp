/**
 * Network allowlist for jailed research agents (hive-sandbox-3).
 *
 * Checked at PreToolUse: every http(s) URL in the input of a tool call that can fetch must be on the
 * allowlist of the agent's doing card (plus config.netAllowDefault). Anything else is
 * denied with instructions for the agent to request a grant from the Boss if truly needed.
 * This mediates tool calls only; a jailed process opening its own sockets is not stopped.
 */

import { shellCommandOf } from './agentGuard';
import { unwrapJsonString } from './bossStopGuard';

/** Tools that write files: a URL in their input is a citation, not a fetch. */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch']);
const WRITE_TOOL_NAME = /write|edit|replace|create_file|patch/i;

const CAMP_TOOL_PREFIX = 'mcp__camp__';
/** Camp tools that only record or send text: a URL in their input is a citation. A tool that loads a page, runs a
 *  command or an agent, or uses a git remote never belongs here; one that is not listed is checked. */
export const CAMP_TEXT_TOOLS: ReadonlySet<string> = new Set([
  // Workers, reviewers and the vault keeper (workerTools.ts)
  'finish_card', 'patch_my_card', 'inform', 'report_friction', 'review_verdict', 'vault_pass', 'visual_verdict',
  // The Boss and dispatcher (campToolRegistry.ts)
  'ask_lime', 'ask_human', 'answer_ask', 'create_card', 'patch_card', 'dispatch', 'send', 'restart_agent', 'interrupt_agent',
  'archive_agent', 'clear_pin', 'set_focus', 'friction_handled', 'unity_hold', 'save_opportunity'
]);

/** The Camp tool a call reaches, or null. agy wraps MCP calls: call_mcp_tool { ServerName, ToolName, Arguments }. */
function campToolOf(toolName: string, input: unknown): string | null {
  if (toolName.startsWith(CAMP_TOOL_PREFIX)) return toolName.slice(CAMP_TOOL_PREFIX.length);
  if (toolName !== 'call_mcp_tool') return null;
  const call = (input ?? {}) as Record<string, unknown>;
  return unwrapJsonString(call.ServerName) === 'camp' ? String(unwrapJsonString(call.ToolName)) : null;
}

/** Whether the tool itself fetches nothing from its input, so a URL in it is not checked here. The list alone
 *  decides for a Camp tool: WRITE_TOOL_NAME also matches inside words (run_credits_card contains "edit"). */
function fetchesNothing(toolName: string, input: unknown): boolean {
  const campTool = campToolOf(toolName, input);
  if (campTool !== null) return CAMP_TEXT_TOOLS.has(campTool);
  // Claude's Code Mode script: its sealed context has no network, and every tool it calls gets its own PreToolUse.
  if (toolName === 'REPL') return true;
  return WRITE_TOOLS.has(toolName) || WRITE_TOOL_NAME.test(toolName);
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Hosts the Gemini judge (agy-ask) dials. Every art-kind card runs it, so its jail allows
 *  them without a grant; exact hosts, never googleapis.com. */
export const AGY_JUDGE_NET_HOSTS: readonly string[] = ['www.googleapis.com', 'daily-cloudcode-pa.googleapis.com', 'play.googleapis.com'];

/** A shell command fetches only when it runs a network tool or opens a connection in code;
 *  a URL that is only text (an XML namespace, an echo, a commit message) is not checked here.
 *  The jail proxy still sees every real connection. */
/** git global options that may sit between `git` and its subcommand: -C <path>, -c <k=v>, --git-dir=, --work-tree=. */
const GIT_ARG = '(?:"[^"]*"|\'[^\']*\'|\\S+)';
const GIT_GLOBAL_OPTS = `(?:\\s+(?:-[Cc]\\s+${GIT_ARG}|--(?:git-dir|work-tree|namespace|exec-path|super-prefix|config-env)(?:=${GIT_ARG}|\\s+${GIT_ARG})|--?[\\w-]+))*`;
const NET_TOOL_ALTS = 'curl|wget|https?|xh|nc|ncat|netcat|socat|telnet|ssh|scp|sftp|rsync|ftp|lftp|aria2c|yt-dlp|youtube-dl|agy-ask|Invoke-WebRequest|Invoke-RestMethod|iwr|irm';
const GIT_NET_SUBS_ALL = 'clone|fetch|pull|push|ls-remote';
const GIT_NET_SUBS_BOSS = 'clone|ls-remote';
const netToolRe = (gitSubs: string): RegExp => new RegExp(`(?:^|[\\s;&|(\`$/])(?:${NET_TOOL_ALTS}|git${GIT_GLOBAL_OPTS}\\s+(?:${gitSubs}))(?=$|[\\s;&|)'"])`, 'i');
const NET_TOOL_RE = netToolRe(GIT_NET_SUBS_ALL);
const NET_CALL_RE = /\b(?:urlopen|urlretrieve|requests\.(?:get|post|put|head|delete|patch|request|Session)|httpx|aiohttp|fetch\s*\(|https?\.(?:get|request)\s*\(|WebClient|HttpClient|create_connection)/;

function shellFetches(command: string): boolean {
  return NET_TOOL_RE.test(command) || NET_CALL_RE.test(command);
}

// Shell separators end a URL too: `curl https://github.com; echo` must yield github.com.
const URL_RE = /\bhttps?:\/\/[^\s'"`<>()\\;|&,]+/gi;

export function hostAllowed(host: string, allow: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (LOOPBACK.has(h)) return true;
  return allow.some((entry) => {
    const raw = entry.trim().toLowerCase();
    // "=host" (the Boss allowlist): that host only, no subdomains.
    if (raw.startsWith('=')) { const exact = raw.slice(1).replace(/\.$/, ''); return !!exact && h === exact; }
    const e = raw.replace(/^\*?\./, '');
    return !!e && (h === e || h.endsWith(`.${e}`));
  });
}

function strings(v: unknown, out: string[]): void {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
}

/** A shell expansion in a URL's host: `$H`, `${H}`, `$(cmd)` or a backtick. */
const SHELL_EXPANSION = /[$`]/;
// URL_RE needs a host character and stops at a backtick, so `https://\`cmd\`` needs its own match.
const BACKTICK_HOST_RE = /\bhttps?:\/\/`/gi;

/** The http(s) URLs in a tool call's input: literal hosts (lowercased, in order, deduped)
 *  and how many URLs build their host at runtime, which no allowlist entry can name. */
function scanUrls(toolName: string | undefined, input: unknown): { hosts: string[]; dynamic: number } {
  const hosts: string[] = [];
  let dynamic = 0;
  if (toolName && fetchesNothing(toolName, input)) return { hosts, dynamic };
  const texts: string[] = [];
  const command = shellCommandOf(toolName, input);
  if (command !== null) { if (shellFetches(command)) texts.push(command); }
  else strings(input, texts);
  for (const t of texts) {
    dynamic += t.match(BACKTICK_HOST_RE)?.length ?? 0;
    for (const m of t.matchAll(URL_RE)) {
      const authority = m[0].replace(/^https?:\/\//i, '').split(/[/?#]/)[0];
      if (SHELL_EXPANSION.test(authority)) { dynamic++; continue; }
      let host: string;
      try { host = new URL(m[0]).hostname.toLowerCase(); } catch { continue; }
      if (host && !hosts.includes(host)) hosts.push(host);
    }
  }
  return { hosts, dynamic };
}

/** The Boss's shell may push, fetch and pull (agentGuard verifies the push destination against
 *  bossPushOwners); every other network tool, and git clone / ls-remote, is web access. */
const BOSS_NET_TOOL_RE = netToolRe(GIT_NET_SUBS_BOSS);

/** A quoted segment is text (a jq program, an echo) unless it runs a network tool in command
 *  position (`bash -c 'curl ...'`). Only the Boss check strips it. */
const QUOTED_RE = /"(?:[^"\\]|\\.)*"|'[^']*'/g;
const QUOTED_RUNS_TOOL_RE = new RegExp(`(?:^["']\\s*|[;&|(]\\s*)(?:sudo\\s+)?(?:${NET_TOOL_ALTS}|git${GIT_GLOBAL_OPTS}\\s+(?:${GIT_NET_SUBS_BOSS}))(?=$|[\\s;&|)'"])`, 'i');
function withoutQuotedText(command: string): string {
  return command.replace(QUOTED_RE, (q) => (QUOTED_RUNS_TOOL_RE.test(q) ? ` ${q.slice(1, -1)} ` : '""'));
}

/** Web-reading tools by name, native or from an MCP server (mcp__<server>__<tool>). */
const WEB_TOOL_NAME = /^(?:WebFetch|WebSearch|web_search|web_fetch|web_search_call)$|^mcp__.*(?:fetch|web[_-]?search|browse|scrape)/i;

export const BOSS_WEB_DENY = 'Denied by Camp: the Boss has no web access, whatever the guard override (Lime ruling 2026-12-08: a prompt-injected Boss does far more damage than a worker). '
  + 'Put the need on a worker card: a worker reads the page under that card\'s network allowlist and reports back, and you read only the report.';

/** Every Claude in Chrome tool, matched by server so one added later is refused by default. */
const CHROME_TOOL_PREFIX = 'mcp__claude-in-chrome__';
/** The only ones the Boss may call: is the extension connected, and close a left-over tab. */
const BOSS_CHROME_ALLOWED: ReadonlySet<string> = new Set(['tabs_context_mcp', 'tabs_close_mcp'].map((t) => CHROME_TOOL_PREFIX + t));

export const BOSS_CHROME_DENY = 'Denied by Camp: the Boss has no web access, and that covers every page in Claude in Chrome, local addresses included (Lime ruling 2026-12-08: a prompt-injected Boss does far more damage than a worker). '
  + 'Put the need on a worker card tagged needs ["chrome"] and read only that worker\'s report.';

/** Deny reason when the Boss's tool call reads the web, else undefined. A shell call to loopback only is allowed; a
 *  Chrome page tool is refused at any address. No override lifts it. */
export function bossWebDecision(toolName: string | undefined, input: unknown): string | undefined {
  if (toolName?.startsWith(CHROME_TOOL_PREFIX)) return BOSS_CHROME_ALLOWED.has(toolName) ? undefined : BOSS_CHROME_DENY;
  if (toolName && WEB_TOOL_NAME.test(toolName)) return BOSS_WEB_DENY;
  const command = shellCommandOf(toolName, input);
  if (command === null || !(BOSS_NET_TOOL_RE.test(withoutQuotedText(command)) || NET_CALL_RE.test(command))) return undefined;
  const { hosts, dynamic } = scanUrls(toolName, input);
  const loopbackOnly = hosts.length > 0 && !dynamic && hosts.every((h) => LOOPBACK.has(h));
  return loopbackOnly ? undefined : BOSS_WEB_DENY;
}

/** Literal hosts of the http(s) URLs in a tool call's input, lowercased, in order, deduped. */
export function urlHostsOf(toolName: string | undefined, input: unknown): string[] {
  return scanUrls(toolName, input).hosts;
}

export function netDecision(o: { toolName: string | undefined; input: unknown; allow: readonly string[]; taskId: string }): { blocked: string[]; deny?: string } {
  const { hosts, dynamic } = scanUrls(o.toolName, o.input);
  const blocked = hosts.filter((h) => !hostAllowed(h, o.allow));
  if (!blocked.length && !dynamic) return { blocked };
  const reasons: string[] = [];
  if (blocked.length) {
    const list = blocked.join(', ');
    reasons.push(`${list} ${blocked.length > 1 ? 'are' : 'is'} not on the network allowlist for task ${o.taskId}. `
      + `If this card truly needs ${blocked.length > 1 ? 'these hosts' : 'the host'}, send the Boss a request naming the card, the host and why. `
      + 'Carry on without it until boss adds it to the card; do not try another route to the same host.');
  }
  if (dynamic) {
    reasons.push('A URL host built from a shell variable or substitution is not resolvable statically; the proxy decides at runtime. '
      + 'Write the host literally so it can be checked against the allowlist.');
  }
  return { blocked, deny: reasons.join(' ') };
}
