#!/usr/bin/env node
'use strict';
/**
 * Card 2493: count worker tool calls spent waiting on a long job, before and after a split time.
 * A waiting call runs hive-unity-wait, or loops (until/while + sleep) on a result.json.
 * Reads Claude transcripts (assistant tool_use Bash) and Codex rollouts (function_call exec_command/shell).
 *
 *   node scripts/job-wait-report.cjs --split 2026-12-10T00:00:00Z <transcript.jsonl>...
 * prints {"before":N,"after":M}.
 */

const fs = require('node:fs');

const WAIT_BINARY = /\bhive-unity-wait\b/;
const RESULT_LOOP = /\b(until|while)\b[\s\S]*result\.json[\s\S]*\bsleep\b/;

function isWaitCommand(command) {
  return typeof command === 'string' && (WAIT_BINARY.test(command) || RESULT_LOOP.test(command));
}

/** The shell commands one transcript line runs, with the line's timestamp. */
function commandsOf(line) {
  let row;
  try { row = typeof line === 'string' ? JSON.parse(line) : line; } catch { return { at: null, commands: [] }; }
  if (!row || typeof row !== 'object') return { at: null, commands: [] };
  const at = typeof row.timestamp === 'string' ? row.timestamp : null;
  const commands = [];
  const content = row.message && Array.isArray(row.message.content) ? row.message.content : [];
  for (const c of content) {
    if (c && c.type === 'tool_use' && c.input && typeof c.input.command === 'string') commands.push(c.input.command);
  }
  const p = row.payload;
  if (p && p.type === 'function_call' && typeof p.arguments === 'string') {
    try {
      const a = JSON.parse(p.arguments);
      const cmd = Array.isArray(a.command) ? a.command.join(' ') : a.cmd ?? a.command;
      if (typeof cmd === 'string') commands.push(cmd);
    } catch { /* not JSON */ }
  }
  return { at, commands };
}

/** Waiting calls before and after the split (ISO time). Lines without a timestamp are skipped. */
function countWaitCalls(lines, { split }) {
  const splitMs = Date.parse(split);
  const out = { before: 0, after: 0 };
  for (const line of lines) {
    const { at, commands } = commandsOf(line);
    const ms = at ? Date.parse(at) : NaN;
    if (!Number.isFinite(ms)) continue;
    const n = commands.filter(isWaitCommand).length;
    if (ms < splitMs) out.before += n; else out.after += n;
  }
  return out;
}

module.exports = { countWaitCalls, isWaitCommand };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--split');
  if (i < 0 || !argv[i + 1]) { process.stderr.write('usage: job-wait-report.cjs --split <iso> <transcript.jsonl>...\n'); process.exit(2); }
  const split = argv[i + 1];
  const files = argv.filter((_, j) => j !== i && j !== i + 1);
  const total = { before: 0, after: 0 };
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const r = countWaitCalls(text.split('\n').filter(Boolean), { split });
    total.before += r.before;
    total.after += r.after;
  }
  process.stdout.write(JSON.stringify(total) + '\n');
}
