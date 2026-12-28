#!/usr/bin/env node
'use strict';
// Which questions on the board the undefined-subject check refuses. Reads only.
//   node scripts/ask-subject-replay.cjs [--hive DIR]
// Prints a markdown table of the refused questions to sort into right and wrong (a wrong one is a false positive),
// with counts for all questions and for the open ones. Exits 1 when card 778's question is on the board and passes.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// load-ts swaps HOME for a throwaway, so the real path is fixed before it loads.
const HOME = os.homedir();
const at = process.argv.indexOf('--hive');
const hiveDir = at >= 0 && process.argv[at + 1] ? path.resolve(process.argv[at + 1]) : path.join(HOME, 'HarnessAgents', 'hive');

const loadTs = require('../test-support/load-ts.cjs');
const { undefinedSubjectError } = loadTs('src/shared/askSubject.ts');

/** The card whose question Lime could not read. */
const KNOWN = 'task-20261214223751-778';

const list = (v) => (Array.isArray(v) ? v : []);
const cell = (s) => String(s ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim().slice(0, 140);

const tasks = list(JSON.parse(fs.readFileSync(path.join(hiveDir, 'tasks.json'), 'utf8')).tasks);
const asks = tasks.flatMap((t) => list(t?.humanQA)
  .filter((e) => typeof e?.q === 'string')
  .map((e) => ({ card: t, q: e.q, open: !e.a && !e.dismissedAt && t.status !== 'done' })));
const hits = asks.filter((e) => undefinedSubjectError(e.q));
const open = (l) => l.filter((e) => e.open).length;

const out = [
  '| Card | Title | Open | First line | Right or wrong |',
  '|---|---|---|---|---|',
  ...hits.map((h) => `| ${cell(h.card.id)} | ${cell(h.card.title)} | ${h.open ? 'yes' : ''} | ${cell(h.q.trim().split('\n', 1)[0])} | |`),
  '',
  `${hits.length} of ${asks.length} questions refused; ${open(hits)} of ${open(asks)} open ones.`
];
const caught = hits.some((h) => h.card.id === KNOWN);
const onBoard = asks.some((e) => e.card.id === KNOWN);
out.push(`${KNOWN}: ${caught ? 'caught' : onBoard ? 'MISSED' : 'not on this board'}`);
if (onBoard && !caught) process.exitCode = 1;
process.stdout.write(`${out.join('\n')}\n`);
