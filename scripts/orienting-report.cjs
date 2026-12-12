'use strict';
// Card 2492: calls in the first 3 of each worker session that read card, inbox, tasks.json or git state.
// Run: node scripts/orienting-report.cjs [claude-projects-dir] [scratch-root]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// Read the home before load-ts, which points HOME at a throwaway test home.
const home = os.homedir();
const base = process.argv[2] || path.join(home, '.claude', 'projects');
const scratchRoot = process.argv[3] || path.join(home, '.hive-scratch');
const loadTs = require('../test-support/load-ts.cjs');
const { callsFromClaudeLog, orientingReport } = loadTs('src/main/orientCalls.ts');
// Claude Code names a project folder after its cwd with every '/' and '.' turned into '-'.
const prefix = scratchRoot.replace(/[/.]/g, '-') + '-';
const MIN_CALLS = 4;
const sessions = [];
for (const d of fs.readdirSync(base)) {
  if (!d.startsWith(prefix)) continue;
  for (const f of fs.readdirSync(path.join(base, d))) {
    if (!f.endsWith('.jsonl')) continue;
    const calls = callsFromClaudeLog(fs.readFileSync(path.join(base, d, f), 'utf8'));
    if (calls.length >= MIN_CALLS) sessions.push({ session: f, calls });
  }
}
console.log(JSON.stringify(orientingReport(sessions)));
