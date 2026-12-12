/**
 * Environment construction for agent PTYs, as a pure function so the layering
 * is testable off-process (the same trick `buildMissingCliScript` uses for its
 * `platform` parameter).
 *
 * The layering rule, bottom to top:
 *   1. the inherited environment, minus the parent Claude session's identity
 *      and any model-provider auth or endpoint
 *   2. the app's own defaults (PATH, terminal identity, locale)
 *   3. per-agent values (`opts.env`) — always win, even over the strip below
 *      (except backend selectors and subscription login on restricted agents)
 */

/**
 * The app is often launched from INSIDE a Claude Code session (`npm run dev`
 * typed into a claude terminal), so that session's identity markers arrive via
 * `process.env` and would flow into every agent CLI. CLAUDE_CODE_CHILD_SESSION
 * makes the agent believe it is a child session and silently DISABLES
 * transcript saving ("Transcript saving is off — inherited
 * CLAUDE_CODE_CHILD_SESSION marker"), which breaks --resume for every agent of
 * that run: their sessions never reach disk (bit us live 2026-08-16/17 — no
 * worker transcript ever existed). The session id, pid, messaging socket+token,
 * effort, execpath and entrypoint likewise all describe the PARENT session,
 * never a fresh agent.
 *
 * Stripped by PREFIX rather than by name: the CLI grows new markers faster
 * than a hardcoded list keeps up (a five-name list was already seven short of
 * a live session's dump when review caught it). Agents are top-level sessions
 * regardless of how the app was launched, so they inherit NONE of the parent's
 * Claude identity.
 */
const CLAUDE_MARKER_RE = /^CLAUDE(CODE|_)/;

/**
 * Configuration, not identity: these share the prefix but are the OPERATOR's
 * own choices — where the CLI keeps its config, how it authenticates, which
 * backend serves it. An operator who exported them wants agents to see them,
 * and stripping them breaks agents in exactly the quiet way the strip above
 * exists to prevent. Everything session-scoped stays out of this list.
 */
const CLAUDE_CONFIG_KEEP = new Set([
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX'
]);

/**
 * Model-provider auth and endpoints the parent happens to carry. An agent's engine
 * gets the one key or base URL it needs through layer 3, set on purpose at spawn
 * (BYOK keys, the local engine's ANTHROPIC_*); anything inherited would put a key
 * the agent was never meant to hold, or a route nobody chose, into a tool-capable
 * shell. Every ANTHROPIC_* name goes (headers can carry auth too); for the other
 * providers, their key, token and base-URL names.
 */
/**
 * Backend switches (Bedrock, Vertex, Foundry, and whatever joins them).
 * Strip these when Camp has selected an exclusive backend, including Ollama.
 */
const BACKEND_SWITCH_RE = /^CLAUDE_CODE_USE_/;

/** The subscription login excluded for launches with an exclusive backend. */
const SUBSCRIPTION_AUTH = 'CLAUDE_CODE_OAUTH_TOKEN';

export const PROVIDER_AUTH_RE = /^(ANTHROPIC_.+|(OPENAI|AZURE_OPENAI|GEMINI|GOOGLE|GOOGLE_GENERATIVE_AI|OPENROUTER|GROQ|XAI|MISTRAL|DEEPSEEK|TOGETHER|FIREWORKS|DASHSCOPE)_(API_KEY|AUTH_TOKEN|BASE_URL|API_BASE))$/;

export function buildPtyEnv(
  parentEnv: NodeJS.ProcessEnv,
  userPath: string,
  agentEnv?: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
  opts: { creditsOnly?: boolean; localOnly?: boolean } = {}
): Record<string, string> {
  const restrictedBackend = opts.creditsOnly === true || opts.localOnly === true || agentEnv?.CLAUDE_LOCAL === '1';
  // Layer 1 — inherit, minus the parent session's Claude identity. Only this
  // layer is stripped: a marker set deliberately via `agentEnv` below survives,
  // so per-agent environment overrides (and future per-agent env features)
  // cannot be silently wiped by the strip.
  const inherited: Record<string, string> = {};
  for (const [k, v] of Object.entries(parentEnv)) {
    if (v === undefined) continue;
    if (CLAUDE_MARKER_RE.test(k) && !CLAUDE_CONFIG_KEEP.has(k)) continue;
    if (PROVIDER_AUTH_RE.test(k)) continue;
    if (restrictedBackend && (BACKEND_SWITCH_RE.test(k) || k === SUBSCRIPTION_AUTH)) continue;
    inherited[k] = v;
  }
  const perAgent: Record<string, string> = {};
  for (const [k, v] of Object.entries(agentEnv ?? {})) {
    if (restrictedBackend && (BACKEND_SWITCH_RE.test(k) || k === SUBSCRIPTION_AUTH)) continue;
    perAgent[k] = v;
  }
  return {
    ...inherited,
    PATH: userPath,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    // Help apps that look for a real interactive shell
    FORCE_COLOR: '1',
    // A Finder/Dock-launched Electron app inherits NO locale from launchd
    // (`launchctl getenv LANG` is empty), so without this every child runs in
    // the C/POSIX locale — where macOS's CoreFoundation default text encoding
    // is Mac OS Roman (__CF_USER_TEXT_ENCODING=<uid>:0:0). Any locale-sensitive
    // tool an agent runs then decodes UTF-8 as MacRoman and paints mojibake
    // into the grid ("—" → "‚Äî"), which copy faithfully reproduces. This
    // terminal IS UTF-8 (xterm.js + Unicode11), so say so.
    //
    // LC_CTYPE only, deliberately: it is the character-encoding category. Using
    // LC_ALL would also override collation and date formatting for every user
    // who never exported a locale. A locale the user really did export wins.
    ...(platform === 'win32'
      ? {}
      : {
          LANG: parentEnv.LANG ?? 'en_US.UTF-8',
          LC_CTYPE:
            parentEnv.LC_ALL ?? parentEnv.LC_CTYPE ?? parentEnv.LANG ?? 'en_US.UTF-8'
        }),
    // Per-agent hive identity (AGENT_ID, HIVE_ROOT, …) when provided.
    ...perAgent
  };
}
