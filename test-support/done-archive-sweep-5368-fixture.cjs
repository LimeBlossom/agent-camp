'use strict';

// Shared fixture for test/done-archive-sweep-5368.test.cjs and its -b/-c parts.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const archive = () => loadTs('src/main/doneArchive.ts');

const plan = () => loadTs('src/shared/doneArchivePlan.ts');

const reader = () => loadTs('src/shared/doneArchiveRead.ts');

const LOAD_TS = path.join(__dirname, '..', 'test-support', 'load-ts.cjs');

const OLD = '2026-12-01T00:00:00.000Z';

const done = (id, extra = {}) => ({ id, title: 'title ' + id, status: 'done', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: OLD, doneAt: OLD, ...extra });

const open = (id, extra = {}) => ({ id, title: 'title ' + id, status: 'todo', createdAt: OLD, ...extra });

function makeHive(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-'));
  t.after(() => rmTree(home));
  const mgr = new HiveManager(() => home);
  const root = mgr.root();
  fs.mkdirSync(path.join(root, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }, null, 2));
  const logs = [];
  const appendLog = mgr.appendLog.bind(mgr);
  mgr.appendLog = (row) => { logs.push(row); appendLog(row); };
  return { mgr, root, logs };
}

const liveTasks = (root) => JSON.parse(fs.readFileSync(path.join(root, 'tasks.json'), 'utf8')).tasks;

const archFile = (root) => path.join(root, 'tasks-archive.jsonl');

const archLines = (root) => fs.existsSync(archFile(root)) ? fs.readFileSync(archFile(root), 'utf8').split('\n').filter(Boolean) : [];

const seen = (root) => plan().mergeLiveAndArchive(liveTasks(root), reader().readArchive(root).values());

const BASE = () => [open('o1', { dependsOn: ['pinned'] }), done('pinned'), done('old-a'), done('old-b', { notes: 'x'.repeat(500) }), done('recent', { doneAt: new Date().toISOString() })];

// ── readers outside Camp ────────────────────────────────────────────────────

function runHiveCard(t, root, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hive-card-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'hive-card.cjs');
  fs.writeFileSync(file, loadTs('src/main/hiveCard.ts').HIVE_CARD_CJS);
  return spawnSync(process.execPath, [file, ...args], { env: { ...process.env, HIVE_ROOT: root }, encoding: 'utf8' });
}

module.exports = { HiveManager, archive, plan, reader, LOAD_TS, OLD, done, open, makeHive, liveTasks, archFile, archLines, seen, BASE, runHiveCard };
