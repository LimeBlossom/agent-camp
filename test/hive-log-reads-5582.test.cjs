'use strict';

// A live hive appends log.jsonl asynchronously, so a test that reads the file from disk can miss
// the row it asserts on. Tests read through test-support/hive-log.cjs instead.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logRows } = require('../test-support/hive-log.cjs');
const { OP_ROW, skipRows } = require('../test-support/accepted-review-5582-fixture.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

/** A hive whose log appends stay in flight until release(). */
function heldHive(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hive-log-'));
  fs.mkdirSync(path.join(home, 'hive'));
  const append = fsp.appendFile;
  let release;
  const gate = new Promise((r) => { release = r; });
  fsp.appendFile = async (...args) => { await gate; return append(...args); };
  const hive = new HiveManager(() => home);
  t.after(async () => { release(); await hive.flushWrites(); fsp.appendFile = append; rmTree(home); });
  return { hive, release };
}

/** What a plain read of log.jsonl sees: the read that flaked. */
function diskText(hive) {
  const file = path.join(hive.root(), 'log.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

test('logRows and 5582-c skipRows see an in-flight row that a read of the file misses', (t) => {
  const { hive } = heldHive(t);
  hive.appendLog({ kind: OP_ROW });
  hive.flushWritesSync();
  assert.ok(!diskText(hive).includes(OP_ROW), 'the appendFile hold no longer keeps the row off disk');
  assert.equal(logRows(hive).filter((r) => r.kind === OP_ROW).length, 1);
  assert.equal(skipRows({ hive }).length, 1);
});

test('logRows returns the first row after more rows than logTail\'s default window', async (t) => {
  const { hive, release } = heldHive(t);
  const extra = hive.logTail().length + 250; // the default window is 200
  hive.appendLog({ kind: 'target' });
  for (let i = 0; i < extra; i++) hive.appendLog({ kind: 'flushed', i });
  release();
  await hive.flushWrites();
  for (let i = 0; i < extra; i++) hive.appendLog({ kind: 'queued', i });
  const rows = logRows(hive);
  assert.equal(rows.filter((r) => r.kind === 'target').length, 1);
  assert.equal(rows.filter((r) => r.kind === 'flushed' || r.kind === 'queued').length, extra * 2);
});

// A quoted log.jsonl path outside a write call is a read of the file, or a path built for one.
// None of these can miss an in-flight row: the log is hand-written, written synchronously or by
// another process, only named as a path, or drained with flushWrites before the read. Shrink only.
const ALLOWED = {
  'test/async-file-writer.test.cjs': 3,
  'test/camp-double-start.test.cjs': 1,
  'test/camp-external-restart.test.cjs': 1,
  'test/camp-restart-launch-report.test.cjs': 1,
  'test/camp-restart-rollback-card-2284.test.cjs': 1,
  'test/ensure-hive-no-rewrite.test.cjs': 1,
  'test/gather-usage-ledger.test.cjs': 1,
  'test/hive-host-electron.test.cjs': 1,
  'test/hive-seams-floor-unit.test.cjs': 1,
  'test/jsonl-follow.test.cjs': 1,
  'test/merge-review-by-model.test.cjs': 1,
  'test/old-value-command.test.cjs': 2, // a hand-written history file and its name in the report, no hive runs
  'test/old-value-sweep.test.cjs': 2, // names in a sweep result, no read
  'test/palace-compact.test.cjs': 1,
  'test/session-dies-with-camp.electron.test.cjs': 1,
  'test/snip-4-context.test.cjs': 2,
  'test/speed-summary.test.cjs': 1,
  'test/standup-scan-off-main-2421.test.cjs': 1,
  'test/suite-flake-log.test.cjs': 2,
  'test/worker-context-measure.test.cjs': 3,
  'test-support/agent-rename-floor.cjs': 1, // no hive runs there: the log is hand-written and the rename appends synchronously
};

function directReads(text) {
  return text.split('\n').filter((l) => /['"`\/]log\.jsonl['"`]/.test(l)
    && !/^\s*(\/\/|\*)/.test(l) && !/(writeFileSync|appendFileSync|append)\(/.test(l)).length;
}

test('no test reads a live hive log.jsonl except through logRows', () => {
  const found = {};
  const root = path.join(__dirname, '..');
  for (const dir of ['test', 'test-support']) {
    for (const name of fs.readdirSync(path.join(root, dir))) {
      const file = dir + '/' + name;
      if (!name.endsWith('.cjs') || file === 'test/' + path.basename(__filename) || name === 'hive-log.cjs') continue;
      const n = directReads(fs.readFileSync(path.join(root, file), 'utf8'));
      if (n) found[file] = n;
    }
  }
  assert.deepEqual(found, ALLOWED,
    'read a live hive log with logRows/logText from test-support/hive-log.cjs; lower ALLOWED when a count drops');
});
