'use strict';

/**
 * Card 813: Worker sessions died on SIGTERM and the log named no sender. Every Camp kill path now
 * leaves a row (caller + reason), and an agent-exit row says whether Camp sent the signal.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { KillLedger, suspectsFromPs } = loadTs('src/main/killLedger.ts');

async function freshHive(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-kill-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'a1', name: 'A', provider: 'claude', cwd: home });
  return { home, hive };
}

async function exitRows(home, hive) {
  await hive.flushWrites();
  return logText(hive).split('\n').filter(Boolean)
    .map((l) => JSON.parse(l)).filter((r) => r.kind === 'agent-exit');
}

test('the ledger returns the latest recent kill for a pty and forgets old ones', () => {
  const ledger = new KillLedger();
  ledger.record({ ptyId: 'p1', pid: 10, caller: 'a', reason: 'first', at: 1_000 });
  ledger.record({ ptyId: 'p1', pid: 10, caller: 'floor-window-closed', reason: 'owner window closed', at: 2_000 });
  assert.equal(ledger.recent('p1', 3_000, 5_000).caller, 'floor-window-closed');
  assert.equal(ledger.recent('p1', 60_000, 5_000), undefined, 'a kill older than the window is not the sender');
  assert.equal(ledger.recent('p2', 3_000, 5_000), undefined);
});

test('suspectsFromPs keeps young processes and the pty group, capped', () => {
  const rows = [
    { pid: 1, ppid: 0, pgid: 1, ageSec: 99999, comm: 'systemd' },
    { pid: 50, ppid: 1, pgid: 50, ageSec: 5, comm: 'node' },
    { pid: 60, ppid: 50, pgid: 77, ageSec: 99999, comm: 'claude' }
  ];
  const out = suspectsFromPs(rows, { pgid: 77, maxAgeSec: 120, cap: 10 });
  assert.deepEqual(out.map((r) => r.pid).sort(), [50, 60]);
  assert.equal(suspectsFromPs(rows, { pgid: 77, maxAgeSec: 120, cap: 1 }).length, 1);
});

test('agent-exit names the Camp caller that sent the signal', async (t) => {
  const { home, hive } = await freshHive(t);
  hive.recordAgentExit('a1', { exitCode: 0, signal: 15, sentBy: { ptyId: 'p1', pid: 10, caller: 'floor-window-closed', reason: 'owner window closed', at: 1 } });
  const [row] = await exitRows(home, hive);
  assert.equal(row.sender, 'camp');
  assert.equal(row.sentBy.caller, 'floor-window-closed');
});

test('agent-exit with no Camp kill says not-camp and carries the suspects', async (t) => {
  const { home, hive } = await freshHive(t);
  hive.recordAgentExit('a1', { exitCode: 0, signal: 15, suspects: [{ pid: 50, ppid: 1, pgid: 50, ageSec: 5, comm: 'node' }] });
  const [row] = await exitRows(home, hive);
  assert.equal(row.sender, 'not-camp');
  assert.equal(row.suspects[0].pid, 50);
});

test('suspectsFromPs keeps pty group members and recent starts, drops old unrelated, and caps', () => {
  const rows = [
    { pid: 1, ppid: 0, pgid: 1, ageSec: 99999, comm: 'init' },
    { pid: 2, ppid: 1, pgid: 50, ageSec: 5000, comm: 'claude' },
    { pid: 3, ppid: 1, pgid: 3, ageSec: 10, comm: 'kill' },
  ];
  assert.deepEqual(suspectsFromPs(rows, { pgid: 50 }).map((r) => r.pid), [2, 3]);
  assert.deepEqual(suspectsFromPs(rows, { pgid: 50, cap: 1 }).map((r) => r.pid), [2]);
  assert.deepEqual(suspectsFromPs(rows).map((r) => r.pid), [3]);
});
