import { open } from 'node:fs/promises';
import { Terminal } from '@xterm/headless';
import Database from 'better-sqlite3';
import { protoFields } from './agyRefusals';

export interface PhoneSessionTranscript {
  provider: 'claude' | 'codex' | 'antigravity';
  path: string;
}

type Entry = Record<string, unknown>;
type Event = { text: string } | { thinking: true } | { turn: 'started' | 'ended' };
interface Activity { events: Event[]; truncated: boolean }

const READ_BYTES = 2 * 1024 * 1024;
const AGY_STEP_LIMIT = 513;
const AGY_BLOB_LIMIT = 128 * 1024;
const PREVIEW_CHARS = 240;
const thinking = { thinking: true } as const;

function object(value: unknown): Entry {
  return value !== null && typeof value === 'object' ? value as Entry : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function jsonObject(value: unknown): Entry {
  if (typeof value !== 'string') return object(value);
  try { return object(JSON.parse(value)); } catch { return {}; }
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  return array(value).map((block) => {
    const b = object(block);
    return ['text', 'input_text', 'output_text'].includes(text(b.type)) ? text(b.text) : '';
  }).filter(Boolean).join('\n');
}

function preview(value: string): string {
  const compact = stripAnsi(value).replace(/\s+/g, ' ').trim();
  return compact.length <= PREVIEW_CHARS ? compact : compact.slice(0, PREVIEW_CHARS - 1) + '…';
}

function message(events: Event[], role: string, value: string): void {
  const clean = stripAnsi(value).replace(/\r\n?/g, '\n').trim();
  if (clean) events.push({ text: role + ': ' + clean });
}

function toolCall(events: Event[], name: string, input: unknown, detail = ''): void {
  const args = jsonObject(input);
  const description = detail || ['description', 'command', 'cmd', 'file_path', 'path', 'query', 'CommandLine', 'Path']
    .map((key) => text(args[key])).find(Boolean) || '';
  const title = preview(name || 'tool');
  const summary = preview(description);
  events.push({ text: 'Tool: ' + title + (summary ? ' · ' + summary : '') });
}

function toolResult(events: Event[], output: unknown, failed = false): void {
  const resultData = object(output);
  const value = contentText(output) || contentText(resultData.content) || text(resultData.message);
  const exit = value.match(/(?:^|\n)(?:Process exited with code|Exit code:)\s+(-?\d+)/i);
  const result = failed || resultData.isError === true || (exit && Number(exit[1]) !== 0) ? 'failed' : 'completed';
  const concise = preview(value);
  events.push({ text: 'Tool ' + result + (concise ? ': ' + concise : '') });
}

function claudeEvents(record: Entry, events: Event[]): void {
  if (record.isSidechain || record.isMeta) return;
  const msg = object(record.message);
  if (record.isApiErrorMessage || record.subtype === 'api_error') {
    message(events, 'Error', contentText(msg.content) || text(record.error) || 'Claude API error');
  } else if (record.type === 'assistant' || record.type === 'user') {
    const role = record.type === 'assistant' ? 'Assistant' : 'User';
    if (typeof msg.content === 'string') message(events, role, msg.content);
    for (const block of array(msg.content)) {
      const b = object(block);
      if (b.type === 'text') message(events, role, text(b.text));
      if (b.type === 'tool_use') toolCall(events, text(b.name), b.input);
      if (b.type === 'tool_result') toolResult(events, b.content, b.is_error === true);
      if (b.type === 'thinking' || b.type === 'redacted_thinking') events.push(thinking);
    }
  }
}

function codexEvents(record: Entry, events: Event[]): void {
  const p = object(record.payload);
  if (record.type === 'response_item') {
    switch (p.type) {
      case 'message':
        if (p.role === 'assistant' || p.role === 'user') {
          message(events, p.role === 'assistant' ? 'Assistant' : 'User', contentText(p.content));
        }
        break;
      case 'function_call':
      case 'custom_tool_call':
      case 'mcp_tool_call':
        toolCall(events, text(p.name), p.arguments ?? p.input, p.name === 'apply_patch' ? '' : text(p.command));
        break;
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'mcp_tool_call_output':
        toolResult(events, p.output, p.is_error === true);
        break;
      case 'reasoning':
        events.push(thinking);
        break;
    }
  } else if (record.type === 'event_msg') {
    if (p.type === 'error' || p.type === 'stream_error' || p.type === 'warning') {
      message(events, p.type === 'warning' ? 'Warning' : 'Error', text(p.message) || text(p.error));
    }
    if (p.type === 'task_started' || p.type === 'turn_started') events.push({ turn: 'started' });
    if (['task_complete', 'turn_complete', 'turn_aborted'].includes(text(p.type))) events.push({ turn: 'ended' });
  }
}

async function readJsonActivity(source: PhoneSessionTranscript): Promise<Activity> {
  const file = await open(source.path, 'r');
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - READ_BYTES);
    const data = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(data, 0, data.length, start);
    const records = data.toString('utf8', 0, bytesRead).split('\n');
    if (start) records.shift();
    const events: Event[] = [];
    const decode = source.provider === 'claude' ? claudeEvents : codexEvents;
    for (const line of records) {
      if (line.trim()) decode(jsonObject(line), events);
    }
    return { events, truncated: start > 0 };
  } finally {
    await file.close();
  }
}

interface AgyStep {
  step_type: number;
  status: number;
  metadata?: Uint8Array;
  step_payload?: Uint8Array;
  error_details?: Uint8Array;
}

type Fields = ReturnType<typeof protoFields>;
function fields(bytes: number | Uint8Array | undefined): Fields {
  return bytes instanceof Uint8Array ? protoFields(bytes) : new Map();
}

function protoText(record: Fields, field: number): string {
  const value = record.get(field)?.[0];
  return value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : '';
}

function agyEvents(step: AgyStep, events: Event[]): void {
  const payload = fields(step.step_payload);
  const error = fields(step.error_details);
  const tool = fields(fields(step.metadata).get(4)?.[0]);
  const name = protoText(tool, 2);
  if (step.step_type === 14) {
    message(events, 'User', protoText(fields(payload.get(19)?.[0]), 2));
  }
  if (step.step_type === 15) {
    const reply = fields(payload.get(20)?.[0]);
    const answer = protoText(reply, 1) || protoText(reply, 8);
    if (answer) message(events, 'Assistant', answer);
    else if (step.status === 1 || step.status === 2) events.push(thinking);
  }
  if (name) {
    const entries = fields(payload.get(140)?.[0]).get(1) ?? [];
    const summary = entries.map(fields).find((entry) => protoText(entry, 1) === 'toolSummary');
    toolCall(events, name, protoText(tool, 3), summary ? protoText(summary, 2) : '');
    if (step.status === 3) toolResult(events, '');
    if (step.status === 6) events.push({ text: 'Tool timed out' });
  }
  const detail = protoText(error, 2) || protoText(error, 3);
  if (detail) message(events, 'Error', preview(detail));
  else if (step.step_type === 17) {
    const failure = fields(fields(payload.get(24)?.[0]).get(3)?.[0]);
    const response = object(jsonObject(protoText(failure, 5)).error);
    message(events, 'Error', preview(text(response.message) || protoText(failure, 2)) || 'Antigravity reported an error');
  } else if (step.status === 7 && name) toolResult(events, '', true);
}

function readAgyActivity(path: string): Activity {
  const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 50 });
  try {
    // SQLite caps each copied blob, then this loop caps the whole read.
    const query = db.prepare(`SELECT step_type, status,
      CASE WHEN length(metadata) <= ${AGY_BLOB_LIMIT} THEN metadata END AS metadata,
      CASE WHEN length(step_payload) <= ${AGY_BLOB_LIMIT} THEN step_payload END AS step_payload,
      CASE WHEN length(error_details) <= ${AGY_BLOB_LIMIT} THEN error_details END AS error_details
      FROM steps WHERE step_format = 0 ORDER BY idx DESC LIMIT ${AGY_STEP_LIMIT}`);
    const steps: AgyStep[] = [];
    let bytes = 0;
    let truncated = false;
    for (const step of query.iterate() as Iterable<AgyStep>) {
      bytes += (step.metadata?.byteLength ?? 0) + (step.step_payload?.byteLength ?? 0) + (step.error_details?.byteLength ?? 0);
      if (bytes > READ_BYTES || steps.length === AGY_STEP_LIMIT - 1) { truncated = true; break; }
      steps.push(step);
    }
    const events: Event[] = [];
    for (const step of steps.reverse()) {
      try { agyEvents(step, events); } catch { /* Skip malformed or unsupported steps. */ }
    }
    return { events, truncated };
  } finally {
    db.close();
  }
}

/** Removes terminal escape sequences and control bytes, keeping \n, \r and \t. */
export function stripAnsi(value: string): string {
  return value
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()*+][0-9A-Za-z]/g, '')
    .replace(/\x1b[@-Z\\-_=>78]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

const SPINNER = /^(?:[•·●⏺✻✽✶✷✸✹✳✢✦✧*⠁-⣿]\s*)?(?:thinking|working|generating|processing)(?:[.⋯…]+|\s*\([^)]*\)|\s+\d+(?:\.\d+)?\s*(?:ms|s|m|h))*$/i;
const CLAUDE_SPINNER = /^[✻✽✶✷✸✹✳✢✦✧]\s*\S.*…(?:\s*\([^)]*(?:interrupt|tokens?|\d[sm])[^)]*\))?$/i;
const CHROME = /^(?:[?]\s+(?:for )?shortcuts|(?:press\s+)?(?:esc|escape) to (?:interrupt|cancel)|ctrl\+c to (?:stop|cancel)|shift\+tab to cycle|[─━═╭╮╰╯│┌┐└┘┬┴┤├┼╔╗╚╝║\s]+|[›❯])$/i;

/** Scrollback is a stream of writes. Break on repaint cursors as well as line
 * endings so a carriage-return spinner can't erase the last meaningful line. */
function terminalLine(events: Event[], line: string, seen: Set<string>, repaint: boolean): void {
  const key = line.trim().replace(/\s+/g, ' ');
  if (!key || CHROME.test(key)) return;
  if (SPINNER.test(key) || CLAUDE_SPINNER.test(key) || /^[⠁-⣿]$/.test(key)) {
    events.push(thinking);
    return;
  }
  if (repaint && seen.has(key)) return;
  seen.add(key);
  events.push({ text: line });
}

function terminalActivity(raw: string): Activity {
  const events: Event[] = [];
  const seen = new Set<string>();
  let repaint = false;
  const fragments = raw.split(/(\x1b\[[0-9;?]*(?:A|H|f|F)|\x1b\[\?1049[hl]|\r(?!\n))|\r?\n/);
  for (const part of fragments) {
    if (!part) continue;
    if (part === '\r' || (part.startsWith('\x1b[') && stripAnsi(part) === '')) {
      repaint = true;
      continue;
    }
    terminalLine(events, stripAnsi(part).trimEnd(), seen, repaint);
  }
  return { events, truncated: false };
}

interface Geometry { cols: number; rows: number }

async function terminalScreen(raw: string, geometry?: Geometry | null): Promise<Activity> {
  const cols = Math.max(2, Math.min(500, geometry?.cols ?? 120));
  const rows = Math.max(1, Math.min(200, geometry?.rows ?? 30));
  const terminal = new Terminal({ cols, rows, scrollback: 400, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => terminal.write(raw, resolve));
    const events: Event[] = [];
    const seen = new Set<string>();
    const buffer = terminal.buffer.active;
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i)?.translateToString(true).trimEnd();
      if (line) terminalLine(events, line, seen, true);
    }
    return { events, truncated: false };
  } finally {
    terminal.dispose();
  }
}

async function fallbackActivity(raw: string, geometry?: Geometry | null): Promise<Activity> {
  // Fullscreen CLIs position individual styled spans with row/column moves.
  // Reconstruct the screen before looking for substantive output.
  if (/\x1b\[\?1049h|\x1b\[\d+;(?:[2-9]|\d{2,})[Hf]/.test(raw)) {
    try {
      const screen = await terminalScreen(raw, geometry);
      if (screen.events.some((event) => 'text' in event)) return screen;
    } catch { /* Keep the linear output if the terminal cannot replay it. */ }
  }
  return terminalActivity(raw);
}

function activityLines({ events }: Activity): { lines: string[]; thinking: boolean; finished: boolean } {
  const lines: string[] = [];
  let pending = false;
  let turn: 'started' | 'ended' | undefined;
  for (const event of events) {
    if ('text' in event) {
      for (const line of event.text.split('\n')) lines.push(line);
      pending = false;
    } else if ('turn' in event) {
      turn = event.turn;
      pending = false;
    } else pending = event.thinking;
  }
  return { lines, thinking: pending || turn === 'started', finished: turn === 'ended' && !pending };
}

function lineBytes(line: string): number {
  return Buffer.byteLength(JSON.stringify(line)) + 1;
}

/** Keep the latest lines within both bounds, including JSON string escaping. */
function boundLines(all: string[], maxLines: number, maxBytes: number): { lines: string[]; truncated: boolean } {
  const lines: string[] = [];
  let bytes = 0;
  let clipped = false;
  for (let i = all.length - 1; i >= 0 && lines.length < maxLines; i--) {
    const line = all[i];
    const size = lineBytes(line);
    if (bytes + size > maxBytes) {
      if (size > maxBytes) {
        // Leave room for an ellipsis and any already-kept status line.
        let low = 0;
        let high = Math.min(line.length, maxBytes - bytes);
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (lineBytes(line.slice(0, mid) + '…') <= maxBytes - bytes) low = mid;
          else high = mid - 1;
        }
        const fragment = line.slice(0, low).replace(/[\uD800-\uDBFF]$/, '');
        if (lineBytes(fragment + '…') <= maxBytes - bytes) lines.push(fragment + '…');
        clipped = true;
      }
      break;
    }
    bytes += size;
    lines.push(line);
  }
  return { lines: lines.reverse(), truncated: clipped || lines.length < all.length };
}

export function tailLines(raw: string, maxLines: number, maxBytes: number): { lines: string[]; truncated: boolean } {
  const activity = activityLines(terminalActivity(raw));
  if (activity.thinking) activity.lines.push('Thinking…');
  return boundLines(activity.lines, maxLines, maxBytes);
}

export async function readableTranscript(
  session: PhoneSessionTranscript | null | undefined,
  terminal: () => string | null | undefined,
  maxLines: number,
  maxBytes: number,
  geometry?: Geometry | null
): Promise<{ lines: string[]; truncated: boolean } | null> {
  let activity: Activity | null = null;
  if (session) {
    try { activity = session.provider === 'antigravity' ? readAgyActivity(session.path) : await readJsonActivity(session); }
    catch { /* Missing or locked session log: use the PTY. */ }
  }
  const display = activity && activityLines(activity);
  if (display?.lines.length) {
    const raw = !display.thinking && !display.finished ? terminal() : null;
    if (display.thinking || (raw && activityLines(terminalActivity(raw)).thinking)) {
      display.lines.push('Thinking…');
    }
    const result = boundLines(display.lines, maxLines, maxBytes);
    return { ...result, truncated: result.truncated || !!activity?.truncated };
  }
  const raw = terminal();
  if (raw != null) {
    const fallback = activityLines(await fallbackActivity(raw, geometry));
    if (fallback.thinking || display?.thinking) fallback.lines.push('Thinking…');
    return boundLines(fallback.lines, maxLines, maxBytes);
  }
  return display?.thinking ? boundLines(['Thinking…'], maxLines, maxBytes) : null;
}
