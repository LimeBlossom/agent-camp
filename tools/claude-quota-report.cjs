'use strict';
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { buildClaudeQuotaReport } = loadTs('src/main/claudeQuotaReport.ts');

function readLines(file) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }); }
  catch { return []; }
}
function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const from = arg('--from');
const to = arg('--to');
const fixture = arg('--fixture');
if ((!from || !to) && !fixture) {
  process.stderr.write('Usage: node tools/claude-quota-report.cjs --from YYYY-MM-DD --to YYYY-MM-DD [--timezone IANA] [--hive PATH] [--quota-history PATH] | --fixture PATH\n');
  process.exitCode = 2;
} else if (fixture) {
  const input = JSON.parse(fs.readFileSync(path.resolve(fixture), 'utf8'));
  process.stdout.write(JSON.stringify(buildClaudeQuotaReport(input), null, 2) + '\n');
} else {
  const hive = path.resolve(arg('--hive') || process.env.HIVE_ROOT || process.cwd());
  const quotaFile = path.resolve(arg('--quota-history') || path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config'), 'Poke Camp', 'claude-quota-history.jsonl'));
  const quotaHistory = readLines(quotaFile);
  const events = readLines(path.join(hive, 'log.jsonl'));
  const usage = readLines(path.join(hive, 'cost-ledger.jsonl'));
  process.stdout.write(JSON.stringify(buildClaudeQuotaReport({ from, to, timezone: arg('--timezone') || 'UTC', quotaHistory, events, usage }), null, 2) + '\n');
}
