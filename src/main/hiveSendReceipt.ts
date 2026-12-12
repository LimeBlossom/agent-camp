/** Receipt helpers shared by the runtime sender and memory consistency check. */
export const HIVE_SEND_CJS = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dir = process.env.AGENT_DIR;
const args = process.argv.slice(2);
function usage() { process.stderr.write('usage: hive-send <recipient> <act> <subject> <body> [--timeout-ms n]\\n'); process.exit(2); }
if (args[0] === '--check-memory' && args.length === 2 && process.env.HIVE_ROOT) {
  let rows = [];
  try { rows = fs.readFileSync(path.join(process.env.HIVE_ROOT, 'log.jsonl'), 'utf8').split('\\n').filter(Boolean).map((line) => JSON.parse(line)); }
  catch { process.stderr.write('unable to verify memory send claims: log.jsonl is missing or malformed\\n'); process.exit(2); }
  const memory = fs.readFileSync(args[1], 'utf8');
  const ids = new Set(rows.filter((r) => r.kind === 'message' && Array.isArray(r.delivered) && r.delivered.length).map((r) => r.id));
  const claims = [];
  for (const id of ids) if (memory.split('\\n').some((line) => line.split(/[^A-Za-z0-9_-]+/).includes(id) && /\\b(?:failed|not delivered|undelivered|dropped)\\b/i.test(line))) claims.push({ id, row: rows.find((r) => r.kind === 'message' && r.id === id) });
  if (!claims.length) { process.stdout.write('memory send claims consistent\\n'); process.exit(0); }
  for (const c of claims) process.stdout.write('conflict: ' + c.id + ' is described as failed, but log.jsonl confirms delivery: ' + JSON.stringify(c.row) + '\\n');
  process.exit(1);
}
if (!dir || args.length < 4) usage();
const [to, act, subject, body, ...opts] = args;
let timeout = 30000;
if (opts.length) { if (opts.length !== 2 || opts[0] !== '--timeout-ms' || !/^\\d+$/.test(opts[1])) usage(); timeout = Number(opts[1]); }
if (!/^[a-zA-Z0-9_-]+$/.test(to) && to !== 'boss' && to !== 'broadcast') usage();
const id = 'send-' + crypto.randomUUID();
const outbox = path.join(dir, 'outbox');
const request = { id, to, act, subject, body };
const requestPath = path.join(outbox, id + '.json');
fs.writeFileSync(requestPath + '.tmp', JSON.stringify(request));
fs.renameSync(requestPath + '.tmp', requestPath);
const receiptPath = path.join(outbox, '.receipts', id + '.json');
const deadline = Date.now() + timeout;
function check() {
  try {
    const r = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    if (r.outcome === 'delivered') { process.stdout.write('delivered ' + id + ' to ' + r.to + '\\n'); process.exit(0); }
    process.stdout.write(r.outcome + ' ' + id + ': ' + (r.reason || 'no recipient delivery') + '\\n'); process.exit(1);
  } catch { }
  if (Date.now() >= deadline) { process.stdout.write('timeout ' + id + ': no correlated receipt; inspect log.jsonl before retrying\\n'); process.exit(3); }
  setTimeout(check, 50);
}
check();
`;

export function findConfirmedFailedSendClaims(memory: string, logRows: Array<Record<string, unknown>>): string[] {
  const delivered = new Set<string>();
  for (const row of logRows) {
    if (row.kind !== 'message' || typeof row.id !== 'string') continue;
    const targets = Array.isArray(row.delivered) ? row.delivered : [];
    if (targets.length) delivered.add(row.id);
  }
  return [...delivered].filter((id) => {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('\\b' + escaped + '\\b[^\\n]{0,100}\\b(?:failed|not delivered|undelivered|dropped)\\b|\\b(?:failed|not delivered|undelivered|dropped)\\b[^\\n]{0,100}\\b' + escaped + '\\b', 'i').test(memory);
  });
}

/** Guard an attempted edit to this agent's memory when the edit text itself
 *  records a failed send contradicted by the hive delivery log. */
const FAILURE_WORD = /\b(?:failed|not delivered|undelivered|dropped)\b/i;
const MESSAGE_ROW = '"kind":"message"';

/** The message rows of a log.jsonl text, parsed; every other line is skipped unparsed (the log runs past 100 MB). */
function messageRows(logText: string): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (let i = logText.indexOf(MESSAGE_ROW); i !== -1; ) {
    const start = logText.lastIndexOf('\n', i) + 1;
    const nl = logText.indexOf('\n', i);
    const end = nl === -1 ? logText.length : nl;
    rows.push(JSON.parse(logText.slice(start, end)));
    i = logText.indexOf(MESSAGE_ROW, end);
  }
  return rows;
}

/** readLog is called only for an edit that could conflict: one that writes this memory and uses a failure word. */
export function memoryWriteConflict(command: string, agentDir: string, readLog: string | (() => string)): { id: string; row: Record<string, unknown> } | null {
  const writes = /(?:>>?|\btee\b|\bsed\s+-i\b|apply_patch|\*\*\* (?:Update|Add) File:)/.test(command);
  const ownMemory = command.includes(joinForMemory(agentDir)) || /\$\{?AGENT_DIR\}?\/memory\.md/.test(command);
  if (!writes || !ownMemory || !FAILURE_WORD.test(command)) return null;
  const logText = typeof readLog === 'string' ? readLog : readLog();
  const hasFailureClaim = /\bsend-[A-Za-z0-9_-]+\b[^\n]{0,120}\b(?:failed|not delivered|undelivered|dropped)\b|\b(?:failed|not delivered|undelivered|dropped)\b[^\n]{0,120}\bsend-[A-Za-z0-9_-]+\b/i.test(command);
  if (!logText.trim()) return hasFailureClaim ? { id: 'log-unavailable', row: { kind: 'error', reason: 'log.jsonl is empty; cannot validate this memory edit' } } : null;
  let rows: Array<Record<string, unknown>>;
  try { rows = messageRows(logText); }
  catch { return hasFailureClaim ? { id: 'log-unavailable', row: { kind: 'error', reason: 'log.jsonl is malformed; cannot validate this memory edit' } } : null; }
  const id = findConfirmedFailedSendClaims(command, rows)[0];
  return id ? { id, row: rows.find((r) => r.kind === 'message' && r.id === id)! } : null;
}

function joinForMemory(agentDir: string): string {
  return agentDir.replace(/[\\/]+$/, '') + '/memory.md';
}

export function hiveSendSh(nodeExe: string, cjsPath: string): string {
  return `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${nodeExe}" "${cjsPath}" "$@"\n`;
}
