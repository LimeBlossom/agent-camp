/** Host endpoint for the local-only jail relay. The Unix socket accepts Anthropic
 * inference requests and constructs new HTTP requests to the fixed Ollama origin. */
import { createServer, request, type ServerResponse } from 'node:http';
import { unlinkSync } from 'node:fs';
import { LOCAL_BASE_URL, LOCAL_MODEL } from './localEngine';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const INFERENCE_TIMEOUT_MS = 600_000;
const INFERENCE_FIELDS = [
  'max_tokens', 'messages', 'metadata', 'stop_sequences', 'stream', 'system',
  'temperature', 'thinking', 'tool_choice', 'tools', 'top_k', 'top_p', 'output_config'
] as const;

function clientToolsOnly(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((tool) =>
    tool && typeof tool.name === 'string' && tool.input_schema &&
    (tool.type === undefined || tool.type === 'custom')
  ));
}

// Only inline media may reach the host. Tool results can contain nested content blocks.
function inlineContentOnly(value: unknown): boolean {
  const pending = [value];
  while (pending.length) {
    const part = pending.pop();
    if (!part || typeof part !== 'object') continue;
    if (Array.isArray(part)) {
      for (const child of part) pending.push(child);
    } else if ('source' in part && part.source && typeof part.source === 'object'
      && (!('type' in part.source) || part.source.type !== 'base64')) {
      return false;
    } else if ('content' in part) {
      pending.push(part.content);
    }
  }
  return true;
}

export function startLocalInferenceProxy(
  sock: string, upstream = new URL(LOCAL_BASE_URL), onInFlight?: (n: number) => void
): Promise<{ close(): void; inFlight(): number }> {
  let activeRequests = 0;
  const reject = (res: ServerResponse, status: number): void => {
    res.writeHead(status, { connection: 'close' }).end();
  };
  const server = createServer(async (req, res) => {
    const match = /^\/v1\/messages(?:\/count_tokens)?(?=\?|$)/.exec(req.url ?? '');
    if (req.method !== 'POST' || !match) {
      reject(res, 403);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let input: Record<string, unknown>;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(res, 413);
          return;
        }
        chunks.push(chunk);
      }
      input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      reject(res, 400);
      return;
    }
    if ((input?.model !== LOCAL_MODEL && input?.model !== `${LOCAL_MODEL}:latest`)
      || !clientToolsOnly(input.tools) || !inlineContentOnly(input.messages) || !inlineContentOnly(input.system)) {
      reject(res, 403);
      return;
    }
    const payload: Record<string, unknown> = { model: LOCAL_MODEL };
    for (const field of INFERENCE_FIELDS) {
      if (Object.hasOwn(input, field)) payload[field] = input[field];
    }
    const body = JSON.stringify(payload);
    activeRequests++;
    onInFlight?.(activeRequests);
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      activeRequests = Math.max(0, activeRequests - 1);
      onInFlight?.(activeRequests);
    };
    const up = request(new URL(match[0], upstream), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
    }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, { 'content-type': reply.headers['content-type'] ?? 'application/json' });
      reply.on('error', () => { finish(); res.destroy(); });
      reply.on('end', finish);
      reply.pipe(res);
    });
    up.setTimeout(INFERENCE_TIMEOUT_MS, () => up.destroy());
    up.on('error', () => {
      finish();
      if (res.headersSent) res.destroy();
      else reject(res, 502);
    });
    res.on('finish', finish);
    res.on('close', () => { finish(); up.destroy(); });
    up.end(body);
  });
  // CONNECT and Upgrade requests never enter the ordinary HTTP handler.
  const rejectTunnel = (_req: unknown, socket: NodeJS.WritableStream): void => {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  };
  server.on('connect', rejectTunnel);
  server.on('upgrade', rejectTunnel);
  const unlink = () => { try { unlinkSync(sock); } catch { /* socket absent */ } };
  unlink();
  return new Promise((resolve, fail) => {
    server.once('error', fail);
    server.listen(sock, () => resolve({
      inFlight: () => activeRequests,
      close: () => {
        server.close();
        server.closeAllConnections();
        unlink();
      }
    }));
  });
}
