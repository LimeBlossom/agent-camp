#!/usr/bin/env node
'use strict';
// Counts empty write_stdin and code-mode wait polls per Codex rollout file.
// Usage: node tools/codex-poll-count.cjs <rollout.jsonl>...
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { codexPollCalls } = loadTs(path.join('src', 'main', 'codexPollGuard.ts'));
const files = process.argv.slice(2);
if (!files.length) { process.stderr.write('usage: codex-poll-count.cjs <rollout.jsonl>...\n'); process.exit(2); }
for (const f of files) {
  const c = codexPollCalls(fs.readFileSync(f, 'utf8'));
  process.stdout.write(`${f}\tempty_write_stdin=${c.emptyWriteStdin} wait=${c.waits} total=${c.total} max_streak=${c.maxStreak}\n`);
}
