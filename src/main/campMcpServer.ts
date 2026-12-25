/**
 * Stdio MCP server for the Boss's camp tools (campTools.ts). Launched by the Claude CLI
 * from the Boss's mcp.json as `electron campMcpServer.js` with ELECTRON_RUN_AS_NODE=1;
 * HIVE_ROOT and AGENT_ID say whose outbox the tools write into. Newline-delimited JSON-RPC.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setMergeEvalEntry } from './mergeEvalHost';
import { getCampMcpTools, handleCampMcpCallAwaited, settleToolCall } from './campTools';
import { handleWorkerToolCall, workerToolsFor } from './workerTools';
import { campRoleFor } from './campRole';
import { launchFolder } from './sessionFolder';
import { queueToolGateRefusal } from './friction';
import { DISPATCHER_TOOL_REFUSAL, dispatcherMayCall } from '../shared/bossLane';

// merge_preflight runs for minutes. It runs in the merge evaluation child, built beside this entry, so this process's one
// thread keeps answering the other tools.
setMergeEvalEntry(join(__dirname, 'mergeEvalChild.js'));

const PROTOCOL_VERSION = '2024-11-05';
const sessionFolder = launchFolder();
const hiveRoot = process.env.HIVE_ROOT ?? '';
const agentId = process.env.AGENT_ID ?? '';
// agy reads MCP servers from one per-user file, so every agy session on the machine starts
// this server. CAMP_BOSS_ID names the one session (by its own inherited AGENT_ID) that owns it.
const bossId = process.env.CAMP_BOSS_ID;
// A card worker's launch sets CAMP_ROLE=worker: it serves the worker tools (workerTools.ts), never the Boss's.
const role = campRoleFor(process.env);
const isWorker = role === 'worker';
// Pichu's launch sets CAMP_ROLE=dispatcher: the Boss's tools without the Decider's (shared/bossLane.ts).
const isDispatcher = role === 'dispatcher';
const isOwner = role === 'owner';

/** camp-mcp.json: Camp's health check reads it to tell a Boss whose camp server never started.
 *  camp-tools.json: this session has its tool list, so the launch pacer may start the next one. */
function checkIn(file: 'camp-mcp.json' | 'camp-tools.json'): void {
  if (!hiveRoot || !agentId) return;
  try {
    const dir = join(hiveRoot, 'agents', agentId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), agentId }));
  } catch { /* the health check reports the missing check-in */ }
}

type Rpc = { id?: string | number | null; method?: string; params?: Record<string, unknown> };

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
}

function handle(req: Rpc): void {
  const { id, method, params } = req;
  if (id === undefined || id === null) return;
  switch (method) {
    case 'initialize':
      if (isOwner && !isWorker && !isDispatcher) checkIn('camp-mcp.json');
      send({ id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'camp', version: '1.0.0' } } });
      return;
    case 'ping':
      send({ id, result: {} });
      return;
    case 'tools/list':
      if (isWorker || isDispatcher || isOwner) checkIn('camp-tools.json');
      send({ id, result: { tools: isWorker ? workerToolsFor(hiveRoot, agentId) : isDispatcher ? getCampMcpTools(hiveRoot).filter((t) => dispatcherMayCall(t.name)) : isOwner ? getCampMcpTools(hiveRoot) : [] } });
      return;
    case 'tools/call': {
      const name = typeof params?.name === 'string' ? params.name : '';
      const args = (params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
      if (isWorker) {
        void settleToolCall(handleWorkerToolCall(name, args, { hiveRoot, agentId, cwd: sessionFolder })).then((result) => send({ id, result }));
        return;
      }
      if (isDispatcher) {
        if (!dispatcherMayCall(name)) {
          queueToolGateRefusal(hiveRoot, agentId, name);
          send({ id, result: { isError: true, content: [{ type: 'text', text: DISPATCHER_TOOL_REFUSAL(name) }] } });
          return;
        }
        void settleToolCall(handleCampMcpCallAwaited(name, args, { hiveRoot, agentId })).then((result) => send({ id, result }));
        return;
      }
      if (!isOwner) {
        send({ id, result: { isError: true, content: [{ type: 'text', text: 'camp tools belong to the Boss session only.' }] } });
        return;
      }
      void settleToolCall(handleCampMcpCallAwaited(name, args, { hiveRoot, agentId })).then((result) => send({ id, result }));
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
  // A reply with no id leaves the caller waiting for good.
  try { handle(req); } catch (e) { send({ id: req.id ?? null, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } }); }
});
