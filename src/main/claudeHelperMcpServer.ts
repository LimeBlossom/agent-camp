/**
 * Stdio MCP server giving a Codex agent its Camp helper. Codex starts it
 * from the agent's config.toml `[mcp_servers.camp_helper]` as `electron claudeHelperMcpServer.js`
 * with ELECTRON_RUN_AS_NODE=1, outside Codex's shell sandbox, which has no network.
 * Each launch asks the live Camp HookServer for eligible providers. Newline-delimited JSON-RPC.
 */

import { launchFolder } from './sessionFolder';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { getHelperMcpTools, handleHelperMcpCall, HELPER_REASON_CODES, type HelperMode, type HelperPlan, type HelperRun } from './claudeHelper';
import { runCodexInspection } from './codexHelperInspection';
import { isEffortLevel } from '../shared/effort';
import { localSpawnEnv } from './localEngine';
import { SHORT_CACHE_ENV } from '../shared/claudeCacheEnv';

const PROTOCOL_VERSION = '2024-11-05';
const HOOK_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
/** The CLI's error is near the end of its stderr, above a crash's stack and property dump; the rest is not kept. */
const STDERR_TAIL_CHARS = 16_000;
const sock = process.env.CAMP_HOOK_SOCK ?? process.env.HIVE_SOCK;
const agentId = process.env.AGENT_ID;

type Rpc = { id?: string | number | null; method?: string; params?: Record<string, unknown> };

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
}

const run: HelperRun = (argv, cwd) => new Promise((resolve, reject) => {
  const env = { ...process.env, ...(argv.local ? localSpawnEnv(true) : {}) };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.HIVE_SOCK;
  delete env.CAMP_HOOK_SOCK;
  if (argv.command === 'claude') Object.assign(env, { DISABLE_AUTOUPDATER: '1', ...SHORT_CACHE_ENV });
  const child = spawn(argv.command, argv.args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += String(d); });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr = (stderr + String(d)).slice(-STDERR_TAIL_CHARS); });
  child.on('error', reject);
  child.on('close', (code) => resolve({ code, stdout, stderr }));
});

function campRequest(event: string, fields: Record<string, unknown> = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!sock) { reject(new Error('Camp helper socket unavailable: CAMP_HOOK_SOCK is not set; restart the agent session in Camp')); return; }
    if (!agentId) { reject(new Error('Camp helper socket unavailable: AGENT_ID is not set; restart the agent session in Camp')); return; }
    const connection = createConnection(sock);
    const timer = setTimeout(() => {
      reject(new Error(`Camp helper socket timed out (at ${sock}): restart the agent session or Camp`));
      connection.destroy();
    }, HOOK_TIMEOUT_MS);
    connection.setEncoding('utf8');
    let reply = '';
    connection.on('connect', () => connection.write(JSON.stringify({ hook_event_name: event, agent_id: agentId, ...fields }) + '\n'));
    connection.on('data', (chunk) => {
      reply += chunk;
      if (Buffer.byteLength(reply) > MAX_RESPONSE_BYTES) {
        reject(new Error('Camp helper reply too large'));
        connection.destroy();
      }
    });
    connection.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.code ? `${err.code} ` : '';
      reject(new Error(`Camp helper socket unavailable (${code}at ${sock}): restart the agent session or Camp`));
    });
    connection.on('end', () => {
      try { resolve(JSON.parse(reply)); } catch { reject(new Error(`Invalid Camp helper reply from ${sock}: restart the agent session or Camp`)); }
    });
    connection.on('close', () => clearTimeout(timer));
  });
}

async function resolvePlan(mode: HelperMode): Promise<HelperPlan> {
  const plan = await campRequest('HelperCandidates', { helper_mode: mode }) as Partial<HelperPlan> | null;
  if (!Array.isArray(plan?.candidates)) throw new Error('Invalid Camp helper plan');
  return {
    candidates: plan.candidates.filter((c) => (c?.provider === 'claude' || c?.provider === 'codex') && typeof c.model === 'string'),
    reason: plan.reason,
    reasonCodes: Array.isArray(plan.reasonCodes)
      ? plan.reasonCodes.filter((code): code is NonNullable<HelperPlan['reasonCodes']>[number] => HELPER_REASON_CODES.includes(code as typeof HELPER_REASON_CODES[number])).slice(0, 8)
      : undefined,
    codexCommand: typeof plan.codexCommand === 'string' && isAbsolute(plan.codexCommand) ? plan.codexCommand : undefined,
    effort: isEffortLevel(plan.effort) ? plan.effort : undefined
  };
}

const sessionFolder = launchFolder();

async function handle(req: Rpc): Promise<void> {
  const { id, method, params } = req;
  if (id === undefined || id === null) return;
  switch (method) {
    case 'initialize':
      send({ id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'camp-helper', version: '1.0.0' } } });
      return;
    case 'ping':
      send({ id, result: {} });
      return;
    case 'tools/list':
      send({ id, result: { tools: getHelperMcpTools() } });
      return;
    case 'tools/call': {
      const name = typeof params?.name === 'string' ? params.name : '';
      const args = (params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
      send({ id, result: await handleHelperMcpCall(name, args, {
        run, cwd: sessionFolder, sessionFolder, resolvePlan, agentDir: process.env.AGENT_DIR || undefined,
        inspectWithCodex: async (task, model, codexCommand, effort) => codexCommand
          ? runCodexInspection(codexCommand, task, model, sessionFolder, process.env.CODEX_HOME, effort)
          : undefined,
        onUsage: async (usage) => { await campRequest('HelperUsage', { model: usage.model, input: usage.input, output: usage.output, cache_read: usage.cacheRead, cache_creation: usage.cacheCreation });  },
        onRefusal: async ({ provider, model, local }, message, resetAtMs) => {
          if (!local) await campRequest('HelperRefusal', { provider, model, message, reset_at_ms: resetAtMs });
        }
      }) });
      return;
    }
    default:
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let req: Rpc;
  try { req = JSON.parse(line) as Rpc; } catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); return; }
  void handle(req).catch(() => send({ id: req.id ?? null, error: { code: -32603, message: 'Camp helper request failed' } }));
});
