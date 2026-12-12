#!/usr/bin/env node
'use strict';
// Findings per merge-review, grouped by authoring model and by day, from the hive log.jsonl.
// Usage: node tools/merge-review-by-model.cjs [path/to/log.jsonl]   (default: $HIVE_ROOT/log.jsonl)
// Rows logged before the author fields existed show as model "(unknown)".
const fs = require('fs');
const path = require('path');

const UNKNOWN_MODEL = '(unknown)';
const NO_DATE = '(no date)';
// Timestamps below this are epoch seconds, above it epoch milliseconds.
const EPOCH_MS_FLOOR = 1e11;

// Tally merge-review rows (one JSON object per line) into per-model and per-day tables.
function summarise(text) {
  const byModel = {}, byDay = {};
  const add = (table, key, findings) => {
    const row = (table[key] ??= { reviews: 0, findings: 0 });
    row.reviews++;
    row.findings += findings;
  };
  for (const line of text.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.kind !== 'merge-review' || !e.ok) continue;
    const findings = Number(e.findings) || 0;
    const t = Number(e.ts ?? e.at);
    const day = t ? new Date(t < EPOCH_MS_FLOOR ? t * 1000 : t).toISOString().slice(0, 10) : NO_DATE;
    add(byModel, e.model ?? UNKNOWN_MODEL, findings);
    add(byDay, day + ' ' + (e.model ?? UNKNOWN_MODEL), findings);
  }
  return { byModel, byDay };
}

function formatTable(title, table) {
  const lines = [title];
  for (const [k, v] of Object.entries(table).sort()) {
    lines.push('  ' + k.padEnd(44) + String(v.reviews).padStart(4) + ' reviews ' + String(v.findings).padStart(4) + ' findings ' + (v.findings / v.reviews).toFixed(2) + '/merge');
  }
  return lines.join('\n');
}

function report(text) {
  const { byModel, byDay } = summarise(text);
  return formatTable('By model', byModel) + '\n' + formatTable('By day and model', byDay) + '\n';
}

module.exports = { summarise, report };

if (require.main === module) {
  const file = process.argv[2] || path.join(process.env.HIVE_ROOT || '.', 'log.jsonl');
  process.stdout.write(report(fs.readFileSync(file, 'utf8')));
}
