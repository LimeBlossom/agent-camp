#!/usr/bin/env node
'use strict';
// Counts inbox-handling calls (and the ack calls among them) per Codex rollout file.
// Usage: node tools/codex-inbox-count.cjs <rollout.jsonl>...
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { codexInboxCalls } = loadTs(path.join('src', 'main', 'codexInboxCount.ts'));
const files = process.argv.slice(2);
if (!files.length) { process.stderr.write('usage: codex-inbox-count.cjs <rollout.jsonl>...\n'); process.exit(2); }
for (const f of files) {
  const c = codexInboxCalls(fs.readFileSync(f, 'utf8'));
  process.stdout.write(`${f}\ttotal=${c.total} inbox=${c.inbox} ack=${c.ack}\n`);
}
