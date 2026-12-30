'use strict';
// Card 615: which agents, models and step kinds wrote the bugs that cost fix cards, next to each agent's own spend.
// Run: node scripts/bug-origin-report.cjs [hive-root]   (default: HIVE_ROOT). Read-only; a confirmed origin is charged, a guess never.
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { reportFromHive } = loadTs('src/main/bugOriginReport.ts');
const { agentIdMapper } = loadTs('src/main/agentRenames.ts');

const root = process.argv[2] || process.env.HIVE_ROOT;
if (!root) { console.error('usage: node scripts/bug-origin-report.cjs <hive-root>'); process.exit(2); }
const read = (name) => { try { return fs.readFileSync(path.join(root, name), 'utf8'); } catch { return ''; } };
const cards = JSON.parse(read('tasks.json') || '{"tasks":[]}').tasks;
console.log(JSON.stringify(reportFromHive({ cards, ledgerText: read('cost-ledger.jsonl'), logText: read('log.jsonl'), mapId: agentIdMapper(root) }), null, 2));
