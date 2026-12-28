/** The pinned Codex app-server and Camp's workspace-scoped dynamic tools. */
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  opendirSync, readSync, realpathSync, statSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { removeTreeSync } from './removeTree';
import { inBackgroundPriority } from './agentScope';
import { DEFAULT_EFFORT, type EffortLevel } from '../shared/effort';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { TextDecoder } from 'node:util';

/** The `-c` overrides of the inspection app-server; effort is Camp's, never the user's global Codex setting. */
export function codexInspectionConfig(modelCatalog: string, effort: EffortLevel = DEFAULT_EFFORT): string[] {
  return [
    'web_search="disabled"', 'project_doc_max_bytes=0', 'agents.enabled=false', 'approval_policy="never"',
    'cli_auth_credentials_store="file"', 'analytics.enabled=false', 'feedback.enabled=false',
    'mcp_servers={}', 'tools.experimental_request_user_input.enabled=false',
    `model_reasoning_effort=${JSON.stringify(effort)}`,
    `model_catalog_json=${JSON.stringify(modelCatalog)}`,
    ...DISABLED_FEATURES.map((name) => `features.${name}=false`)
  ];
}

export const CODEX_INSPECTION_VERSION = 'codex-cli 0.172.0';
export const CODEX_INSPECTION_MODELS = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'] as readonly string[];
const IO_TIMEOUT_MS = 25 * 60_000;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_SEARCH_ENTRIES = 10_000;
const MAX_SEARCH_DEPTH = 24;
const MAX_SEARCH_MATCHES = 40;
const MAX_SEARCH_BYTES = 16 * 1024 * 1024;
const fdPath = (fd: number) => `/proc/self/fd/${fd}`;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function absent(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT'; }
}

function readText(fd: number, limit = MAX_FILE_BYTES): string {
  const info = fstatSync(fd);
  if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error('File denied');
  const bytes = Buffer.allocUnsafe(info.size + 1);
  let length = 0;
  while (length < bytes.length) {
    const count = readSync(fd, bytes, length, bytes.length - length, length);
    if (!count) break;
    length += count;
  }
  if (length === bytes.length || bytes.subarray(0, length).includes(0)) throw new Error('File denied');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
}

/** Copy only short-lived personal login data. Managed accounts can load remote policy
 * before inference. The helper must never refresh or rewrite the caller's login. */
function personalLogin(home: string | undefined): string | undefined {
  if (!home || !isAbsolute(home)) return;
  try {
    const fd = openSync(realpathSync(join(home, 'auth.json')), readFlags);
    try {
      const { auth_mode, tokens, last_refresh } = JSON.parse(readText(fd));
      if (auth_mode !== 'chatgpt' || typeof tokens?.id_token !== 'string'
        || typeof tokens?.access_token !== 'string' || typeof tokens?.account_id !== 'string'
        || typeof last_refresh !== 'string' || !Number.isFinite(Date.parse(last_refresh))) return;
      const claims = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString('utf8'));
      const auth = claims['https://api.openai.com/auth'];
      if (!['free', 'go', 'plus', 'pro', 'prolite'].includes(auth?.chatgpt_plan_type)
        || auth.chatgpt_account_is_fedramp || auth.chatgpt_account_id !== tokens.account_id) return;
      return JSON.stringify({
        auth_mode, last_refresh,
        tokens: { id_token: tokens.id_token, access_token: tokens.access_token, account_id: tokens.account_id, refresh_token: '' }
      });
    } finally { closeSync(fd); }
  } catch { return undefined; }
}

function hostSupported(): boolean {
  return process.platform === 'linux' && absent('/etc/codex') && absent('/.codex')
    && absent('/AGENTS.md') && absent('/AGENTS.override.md') && !absent('/proc/self/fd');
}

function cliEnv(): NodeJS.ProcessEnv {
  // Preserve Camp's current jail proxy and CA roots. Drop provider endpoint overrides,
  // API keys, auth overrides, Git settings, and shell startup variables.
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|LANG|LC_[A-Z_]+|(?:HTTPS?|ALL|NO)_PROXY|SSL_CERT_(?:FILE|DIR))$/i.test(key)));
}

export function codexInspectionReady(command: string, home: string | undefined): boolean {
  if (!hostSupported() || !personalLogin(home)) return false;
  try {
    const result = spawnSync(command, ['--version'], {
      cwd: '/', env: cliEnv(), encoding: 'utf8', timeout: 1500, maxBuffer: 4096
    });
    return result.status === 0 && result.stdout.trim() === CODEX_INSPECTION_VERSION;
  } catch { return false; }
}

const DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'apps', 'plugins', 'remote_plugin', 'multi_agent_v2',
  'hooks', 'skill_search', 'skill_mcp_dependency_install', 'image_generation',
  'view_image', 'request_permissions_tool', 'shell_snapshot',
  'code_mode', 'code_mode_only', 'code_mode_only_strict_3p_tools', 'goals'
];

const inspectionTools = [
  { name: 'read_file', description: 'Read a UTF-8 workspace file by relative path.', key: 'path' },
  { name: 'search_files', description: 'Find literal text in workspace files. Returns matching paths and line numbers.', key: 'query' }
];

export async function runCodexInspection(
  command: string, task: string, model: string, workspace: string, home: string | undefined, effort?: EffortLevel
): Promise<string | undefined> {
  if (!CODEX_INSPECTION_MODELS.includes(model) || !codexInspectionReady(command, home)) return;
  const auth = personalLogin(home);
  if (!auth) return;
  const base = realpathSync(tmpdir());
  // Keep the fresh inference cwd out of repositories and ambient project config.
  // Production Camp's Linux jail mounts a private /tmp.
  if (base !== '/tmp' || ['.git', '.codex', 'AGENTS.md', 'AGENTS.override.md'].some((name) => !absent(join(base, name)))
    || !absent('/.git') || !statSync(workspace).isDirectory()) return;
  const cwd = mkdtempSync(join(base, 'camp-codex-inspection-'));
  try {
    const codexHome = join(cwd, 'home');
    mkdirSync(codexHome, { mode: 0o700 });
    const env = { ...cliEnv(), HOME: cwd, CODEX_HOME: codexHome };
    const catalog = spawnSync(command, ['debug', 'models', '--bundled'], {
      cwd, env, timeout: 1500, encoding: 'utf8', maxBuffer: MAX_CATALOG_BYTES
    });
    if (catalog.status !== 0) return;
    const entry = (JSON.parse(catalog.stdout).models as Array<Record<string, unknown>>)
      .find((item) => item.slug === model);
    if (!entry) return;
    // Model metadata can enable code execution and UI tools independently of feature flags.
    const modelCatalog = join(codexHome, 'models.json');
    writeFileSync(modelCatalog, JSON.stringify({ models: [{
      ...entry, shell_type: 'disabled', tool_mode: 'direct', apply_patch_tool_type: null,
      experimental_supported_tools: [], supports_search_tool: false
    }] }), { mode: 0o600, flag: 'wx' });
    writeFileSync(join(codexHome, 'auth.json'), auth, { mode: 0o600, flag: 'wx' });
    const config = codexInspectionConfig(modelCatalog, effort);
    const args = ['app-server', '--stdio', '--strict-config', ...config.flatMap((value) => ['-c', value])];
    const root = openSync(realpathSync(workspace), readFlags | constants.O_DIRECTORY);
    try {
      return await runInspectionTurn({ command, args, cwd, env, model, task, root });
    } finally { closeSync(root); }
  } finally {
    removeTreeSync(cwd);
  }
}

function runInspectionTurn(o: {
  command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
  model: string; task: string; root: number;
}): Promise<string | undefined> {
  return new Promise((resolve) => {
    // The npm launcher can start a native child. Stop both without leaving the caller's jail.
    const low = inBackgroundPriority(o.command, o.args);
    const child = spawn(low.file, low.args, { cwd: o.cwd, env: o.env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const stop = () => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The process group already exited. */ }
      }
    };
    const timer = setTimeout(stop, IO_TIMEOUT_MS);
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    let result: string | undefined;
    let lastMessage: string | undefined;
    let received = 0;
    const initializeId = 1;
    const threadStartId = 2;
    const turnStartId = 3;
    const finished = 4;
    let stage = initializeId;
    let threadId: string | undefined;
    child.stdin.on('error', stop);
    child.stdout.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_OUTPUT_BYTES) stop();
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (received > MAX_OUTPUT_BYTES) return;
      try {
        const rpc = JSON.parse(line);
        if (rpc.method === 'item/tool/call' && rpc.id !== undefined && stage === turnStartId && rpc.params?.threadId === threadId) {
          const reply = inspectWorkspace(o.root, rpc.params.tool, rpc.params.arguments);
          send({ id: rpc.id, result: reply });
        } else if (rpc.method && rpc.id !== undefined) {
          // No approval, consent or credential requests can leave this process.
          send({ id: rpc.id, error: { code: -32601, message: 'Request denied by inspection mode' } });
        } else if (rpc.id === stage && rpc.error) {
          stop();
        } else if (rpc.id === initializeId && stage === initializeId && rpc.result) {
          stage = threadStartId;
          send({ method: 'initialized' });
          send({ id: threadStartId, method: 'thread/start', params: {
            model: o.model, cwd: o.cwd, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
            baseInstructions: 'Answer the request using the available workspace inspection tools.',
            dynamicTools: inspectionTools.map(({ name, description, key }) => ({
              type: 'function', name, description,
              inputSchema: { type: 'object', properties: { [key]: { type: 'string' } }, required: [key], additionalProperties: false }
            }))
          } });
        } else if (rpc.id === threadStartId && stage === threadStartId && typeof rpc.result?.thread?.id === 'string') {
          if (rpc.result.model !== o.model || rpc.result.approvalPolicy !== 'never' || rpc.result.sandbox?.type !== 'readOnly') {
            stop();
            return;
          }
          stage = turnStartId;
          threadId = rpc.result.thread.id;
          send({ id: turnStartId, method: 'turn/start', params: { threadId, input: [{ type: 'text', text: o.task }] } });
        } else if (stage === turnStartId && rpc.params?.threadId === threadId) {
          if (rpc.method === 'item/completed' && rpc.params.item?.type === 'agentMessage'
              && typeof rpc.params.item.text === 'string') lastMessage = rpc.params.item.text;
          if (rpc.method === 'turn/completed') {
            stage = finished;
            if (rpc.params.turn?.status === 'completed') result = lastMessage;
            stop();
          }
        }
      } catch { stop(); }
    });
    child.on('error', stop);
    child.on('close', () => {
      clearTimeout(timer);
      resolve(result);
    });
    send({ id: initializeId, method: 'initialize', params: {
      clientInfo: { name: 'camp_helper', title: 'Camp Helper', version: '1.0.0' },
      capabilities: { experimentalApi: true }
    } });
  });
}

const privateName = /^(?:\.|node_modules$)|(?:^|[._-])(?:auth|credentials?|secrets?|passwords?|tokens?)(?:$|[._-])|\.(?:key|pem|pfx|p12|jks|keystore)$/i;
const permitted = (name: string) => name.length > 0 && !name.includes('\\') && !name.includes('\0') && !privateName.test(name);

// With each parent open, O_NOFOLLOW applies to every component, even across renames.
// O_NONBLOCK prevents a special file from stalling the tool process before fstat.
function openWithin<T>(root: number, parts: string[], read: (fd: number) => T): T {
  if (!parts.length) return read(root);
  const fd = openSync(join(fdPath(root), parts[0]), readFlags | (parts.length > 1 ? constants.O_DIRECTORY : 0));
  try { return openWithin(fd, parts.slice(1), read); }
  finally { closeSync(fd); }
}

function inspectWorkspace(workspace: number, name: unknown, args: Record<string, unknown> | undefined) {
  const reply = (text: string, success = true) => ({ success, contentItems: [{ type: 'inputText', text }] });
  try {
    const tool = inspectionTools.find((entry) => entry.name === name);
    if (!tool) throw new Error('Unsupported tool');
    const value = args?.[tool.key];
    if (typeof value !== 'string' || !value || value.length > 4096 || Object.keys(args ?? {}).length !== 1) throw new Error('Invalid input');
    if (tool.name === 'read_file') {
      const parts = value.split('/');
      if (parts.length > MAX_SEARCH_DEPTH || !parts.every(permitted)) throw new Error('Path denied');
      return reply(openWithin(workspace, parts, readText));
    }
    return reply(searchWorkspace(workspace, value));
  } catch {
    return reply('Inspection denied or file unavailable', false);
  }
}

function searchWorkspace(workspace: number, query: string): string {
  const matches: Array<{ path: string; line: number }> = [];
  let entries = 0;
  let remaining = MAX_SEARCH_BYTES;
  function search(fd: number, parts: string[]): void {
    const dir = opendirSync(fdPath(fd));
    try {
      while (remaining > 0 && entries < MAX_SEARCH_ENTRIES && matches.length < MAX_SEARCH_MATCHES) {
        const entry = dir.readSync();
        if (!entry) break;
        entries += 1;
        if (!permitted(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
        const next = [...parts, entry.name];
        if (entry.isDirectory() && next.length >= MAX_SEARCH_DEPTH) continue;
        try {
          openWithin(fd, [entry.name], (child) => {
            if (entry.isDirectory()) {
              search(child, next);
            } else {
              const text = readText(child, Math.min(MAX_FILE_BYTES, remaining));
              remaining -= Buffer.byteLength(text);
              const index = text.split('\n').findIndex((line) => line.includes(query));
              if (index >= 0) matches.push({ path: next.join('/'), line: index + 1 });
            }
          });
        } catch { /* Files can disappear, be private, or contain non-text data. */ }
      }
    } finally { dir.closeSync(); }
  }
  search(workspace, []);
  return JSON.stringify({ matches, limitReached: remaining === 0 || entries >= MAX_SEARCH_ENTRIES || matches.length >= MAX_SEARCH_MATCHES });
}
