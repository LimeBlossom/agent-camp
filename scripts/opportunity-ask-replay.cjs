#!/usr/bin/env node
'use strict';
// Which asks and results already on the board the opportunity check would have stopped. Reads only.
//   node scripts/opportunity-ask-replay.cjs [--hive DIR]
// Prints a markdown table to sort into right and wrong, then whether the known applications were caught.
// Exits 1 when one of those was missed or is not on the board.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// load-ts swaps HOME for a throwaway, so the real path is fixed before it loads.
const HOME = os.homedir();
const at = process.argv.indexOf('--hive');
const hiveDir = at >= 0 && process.argv[at + 1] ? path.resolve(process.argv[at + 1]) : path.join(HOME, 'HarnessAgents', 'hive');

const loadTs = require('../test-support/load-ts.cjs');
const { opportunityCue } = loadTs('src/shared/opportunityCue.ts');

/** Real applications that reached Lime, and the kinds of entry each one must be caught in. */
const KNOWN = [
  ['task-20261222171533-713', ['ask', 'result']],
  ['task-20261222005926-602', ['ask']],
  ['task-20261222010651-603', ['ask']]
];

const list = (v) => (Array.isArray(v) ? v : []);
const cell = (s) => String(s ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim().slice(0, 140);

// Done cards leave tasks.json for tasks-archive.jsonl, one card per line. A card in both is read from the board.
const archive = path.join(hiveDir, 'tasks-archive.jsonl');
const archived = fs.existsSync(archive) ? fs.readFileSync(archive, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : [];
const live = list(JSON.parse(fs.readFileSync(path.join(hiveDir, 'tasks.json'), 'utf8')).tasks);
const tasks = [...new Map([...archived, ...live].map((t) => [t?.id, t])).values()];
const entries = tasks.flatMap((t) => [
  ...list(t?.humanQA).map((e) => ({ card: t, kind: 'ask', text: e?.q })),
  ...list(t?.results).map((e) => ({ card: t, kind: 'result', text: e?.text }))
]).filter((e) => typeof e.text === 'string');
const hits = entries.map((e) => ({ ...e, cue: opportunityCue(e.text) })).filter((e) => e.cue);

const out = [
  '| Card | Title | Kind | Matched | First line | Right or wrong |',
  '|---|---|---|---|---|---|',
  ...hits.map((h) => `| ${cell(h.card.id)} | ${cell(h.card.title)} | ${h.kind} | ${cell(h.cue)} | ${cell(h.text.trim().split('\n', 1)[0])} | |`),
  '',
  `${hits.length} of ${entries.length} entries on ${tasks.length} cards matched.`
];
for (const [id, kinds] of KNOWN) {
  for (const kind of kinds) {
    const caught = hits.some((h) => h.card.id === id && h.kind === kind);
    const there = entries.some((e) => e.card.id === id && e.kind === kind);
    out.push(`${id} ${kind}: ${caught ? 'caught' : there ? 'MISSED' : 'not on this board'}`);
    if (!caught) process.exitCode = 1;
  }
}
process.stdout.write(`${out.join('\n')}\n`);
