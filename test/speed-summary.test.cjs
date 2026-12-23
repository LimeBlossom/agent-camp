'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const S = loadTs('src/main/speedSummary.ts');
const { createSpeedSummary } = loadTs('src/main/speedSummaryFile.ts');
const { getSpeedSummarySettings } = loadTs('src/main/config.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const MIN = 60_000;
const lines = (rows) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)));
const parsed = (rows) => lines(rows).map(S.parseSpeedRow).filter(Boolean);

// A landed Camp card, rows as log.jsonl holds them (lists trimmed to the branches that matter).
const BRANCH = 'bulbasaur/deflake-unity-broker-fixed-memory-mxqgsgw2';
const CARD = 'deflake-unity-broker-fixed-memory-mxqgsgw2';
const at = { target: 'lime/local', branch: BRANCH };
const LANDED = [
  { ts: 1797785047805, kind: 'suite-queued', ...at, position: 12, agentId: 'bulbasaur-muek49ok', card: CARD },
  { ts: 1797789810434, kind: 'camp-batch-gate', target: 'lime/local', branches: [BRANCH, 'tepig/task-20261216125400-820'], runs: 5, window: 5, accepted: [BRANCH], declined: [] },
  { ts: 1797789834213, kind: 'suite-started', ...at, agentId: 'bulbasaur-muek49ok' },
  { ts: 1797789834463, kind: 'camp-batch-verdict-missed', ...at, reason: 'head-not-merged' },
  { ts: 1797790184877, kind: 'camp-batch-gate', target: 'lime/local', branches: [BRANCH], runs: 1, window: 2, accepted: [BRANCH], declined: [] },
  { ts: 1797790184887, kind: 'suite-finished', ...at, lane: 'camp', durationMs: 350674, outcome: 'ran', suiteRuns: 1, agentId: 'bulbasaur-muek49ok' },
  { ts: 1797790185527, kind: 'suite-started', ...at, job: 'merge-review', agentId: 'bulbasaur-muek49ok' },
  { ts: 1797790185528, kind: 'suite-queue-state-dropped', branch: BRANCH, card: CARD, reason: 'merged' }
];

const SENT_BACK = [
  { ts: 1797792426328, kind: 'review-open', id: 'task-20261216120603-813', reviewCard: 'task-20261220124706-rvci91', head: 'b1a8978bf4422749dc3c212e8be563aaa4c8a8ef', round: 1 },
  { ts: 1797792652682, kind: 'rework', from: 'rowlet-mxh3q88p', id: 'task-20261216120603-813', reopened: true, requeued: true, escalate: false },
  { ts: 1797793768365, kind: 'done-precheck-passed', from: 'bulbasaur-muek49ok', id: 'task-20261216120603-813', head: '6ec97e8f967cb8283c77ed884fd2e783a4ffd8ed' }
];

const UNITY = [
  { ts: 1797795575104, kind: 'unity-preflight-start', reqId: 'gt-gate-1797794064756-1l52za', executeMethod: null, timeoutSec: 3600 },
  { ts: 1797795727832, kind: 'unity-preflight-run', reqId: 'gt-gate-1797794064756-1l52za', ok: false, exitCode: 2, reason: 'Unity exited with code 2; see unity.log', durationSec: 150.6 }
];
const STALLED = [
  { ts: 1797796695231, kind: 'unity-run-start', agentId: 'bulbasaur-muek49ok', reqId: 'bake-all-r5', executeMethod: 'Bake.All' },
  { ts: 1797798969231, kind: 'unity-run', agentId: 'bulbasaur-muek49ok', reqId: 'bake-all-r5', ok: false, reason: 'stalled: no progress (unity.log, console.log or Library) for 15 minutes; the process group was killed', durationSec: 2274 }
];

test('a landed Camp card: latency, two suite runs, and the rerun after the lost verdict', () => {
  const { camp, gt } = S.laneStats(parsed(LANDED), 1797739200000, 1797900000000);
  assert.equal(camp.landed, 1);
  assert.equal(camp.medianMin, 5137723 / MIN);
  assert.equal(camp.p90Min, 5137723 / MIN);
  assert.equal(camp.runsPerCard, 2);
  assert.equal(camp.lostMin['lost batch verdict'], 350674 / MIN);
  assert.equal(gt.landed, 0);
  assert.equal(gt.medianMin, null);
});

test('lost minutes: a static-only red run, and a run cut off by a restart', () => {
  const rows = parsed([
    { ts: 1000, kind: 'suite-queued', ...at },
    { ts: 2000, kind: 'suite-started', ...at },
    { ts: 2000 + 3 * MIN, kind: 'camp-batch-gate-run', target: 'lime/local', ok: false, failingFiles: ['test/no-fixed-sleeps.test.cjs'] },
    { ts: 2000 + 5 * MIN, kind: 'camp-batch-gate-run', target: 'lime/local', ok: false, failingFiles: ['test/hive.test.cjs'] },
    { ts: 2000 + 9 * MIN, kind: 'app-start' }
  ]);
  const { camp } = S.laneStats(rows, 0, 1e9);
  assert.equal(camp.redRuns, 2);
  assert.equal(camp.lostMin['static-only red'], 3);
  assert.equal(camp.lostMin.restart, 9);
});

test('a send-back and its next accepted done, and a second send-back at the same head', () => {
  const one = S.reworkStats(parsed(SENT_BACK), 1797739200000, 1797900000000);
  assert.deepEqual(one.bySource, { reviewer: 1 });
  assert.equal(one.cards, 1);
  assert.equal(one.medianMin, (1797793768365 - 1797792652682) / MIN);
  assert.equal(one.repeatsAtHead, 0);
  const again = S.reworkStats(parsed([...SENT_BACK.slice(0, 2), { ...SENT_BACK[1], ts: 1797792700000, from: 'harness' }]), 0, 2e12);
  assert.equal(again.sendBacks, 2);
  assert.equal(again.repeatsAtHead, 1);
  assert.equal(again.answered, 0);
});

test('Unity: request to result from the id stamp, and a stalled run holds its slot', () => {
  const runs = S.unityRuns(parsed([...UNITY, ...STALLED]));
  const sub = (run) => S.submittedInId(run.reqId) ?? 1797796690000;
  const u = S.unityStats(runs, sub, 0, 2e12, 1);
  assert.equal(u.requests, 2);
  assert.equal(u.n, 2);
  assert.ok(Math.abs(u.medianSec - ((1797795727832 - 1797794064756) + (1797798969231 - 1797796690000)) / 2000) < 1e-9);
  assert.equal(u.ended.stalled.runs, 1);
  assert.equal(u.ended.stalled.slotHours, 2274 / 3600);
  assert.equal(u.methods.length, 1, 'capped to the busiest');
});

test('a settings value that is not a whole number above 0 reads as the default', () => {
  assert.deepEqual(getSpeedSummarySettings({}), { shortHours: 24, longDays: 7, topMethods: 5 });
  assert.deepEqual(getSpeedSummarySettings({ speedSummaryShortHours: 0, speedSummaryLongDays: '3', speedSummaryTopMethods: 2.5 }), { shortHours: 24, longDays: 7, topMethods: 5 });
  assert.deepEqual(getSpeedSummarySettings({ speedSummaryShortHours: 6, speedSummaryLongDays: 3, speedSummaryTopMethods: 2 }), { shortHours: 6, longDays: 3, topMethods: 2 });
});

function hiveDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-speed-'));
  t.after(() => rmTree(root));
  return root;
}

function summaryFor(root, extra = {}) {
  const logged = [];
  const summary = createSpeedSummary({
    root: () => root, settings: () => ({ shortHours: 24, longDays: 7, topMethods: 5 }), now: () => 1797800000000,
    flushed: async () => {}, log: (row) => logged.push(row), ...extra
  });
  return { summary, logged };
}

test('the file is written from the log, counts a corrupt line, and picks up only new rows next time', async (t) => {
  const root = hiveDir(t);
  const log = path.join(root, 'log.jsonl');
  const file = path.join(root, 'speed-summary.md');
  fs.writeFileSync(log, lines([...LANDED, '{"ts":1797790000000,"kind":"rework","from":', ...UNITY]).join('\n') + '\n');
  const { summary, logged } = summaryFor(root);
  await summary.refresh();
  let md = fs.readFileSync(file, 'utf8');
  assert.match(md, /\| cards landed \| 1 \| 0 \|/);
  assert.match(md, /\| queued to landed, median min \| 85\.6 \| - \|/);
  assert.match(md, /\| merge gate \| 1 \| 1 \| 1663 \| 1663 \|/);
  assert.match(md, /Rows read \(counted kinds\): 10\. Unparseable rows skipped: 1\./);
  fs.appendFileSync(log, lines(SENT_BACK).join('\n') + '\n');
  await summary.refresh();
  md = fs.readFileSync(file, 'utf8');
  assert.match(md, /Rows read \(counted kinds\): 13\. Unparseable rows skipped: 1\./);
  assert.match(md, /\| reviewer \| 1 \|/);
  assert.deepEqual(logged, []);
});

test('a request with no stamp in its id is timed from its request file', async (t) => {
  const root = hiveDir(t);
  const dir = path.join(root, 'agents', 'bulbasaur-muek49ok', 'unity-requests', '.failed');
  fs.mkdirSync(dir, { recursive: true });
  const request = path.join(dir, 'bake-all-r5.json');
  fs.writeFileSync(request, '{}');
  fs.utimesSync(request, 1797796600, 1797796600);
  fs.writeFileSync(path.join(root, 'log.jsonl'), lines(STALLED).join('\n') + '\n');
  await summaryFor(root).summary.refresh();
  assert.match(fs.readFileSync(path.join(root, 'speed-summary.md'), 'utf8'), /\| Bake\.All \| 1 \| 1 \| 2369 \| 2369 \|/);
});

test('the hive repo ignores the summary, so a refresh never enters its history', async (t) => {
  const home = hiveDir(t);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Worker', provider: 'claude', cwd: home, isDispatcher: true });
  await hive.appends.flush();
  const ignored = fs.readFileSync(path.join(home, 'hive', '.gitignore'), 'utf8').split('\n');
  assert.ok(ignored.includes('speed-summary.md'));
});

test('a write that fails logs one row and does not throw', async (t) => {
  const root = hiveDir(t);
  fs.writeFileSync(path.join(root, 'log.jsonl'), '');
  fs.mkdirSync(path.join(root, 'speed-summary.md'));
  const { summary, logged } = summaryFor(root);
  await summary.refresh();
  assert.equal(logged.length, 1);
  assert.equal(logged[0].kind, 'speed-summary-failed');
});

test('app start and card landings refresh it, no other row does', async (t) => {
  const root = hiveDir(t);
  let asked = 0;
  const { summary } = summaryFor(root, { root: () => { asked++; return null; } });
  summary.onLogRow('spawn');
  summary.onLogRow('unity-run');
  summary.onLogRow('land-push');
  assert.equal(asked, 0);
  // The queue drops a merged branch just after its push, so the drop is the row that completes a card.
  summary.onLogRow('suite-queue-state-dropped');
  assert.ok(asked > 0, 'a card leaving the queue');
  await summary.refresh();
  asked = 0;
  summary.onLogRow('app-start');
  await summary.refresh();
  assert.ok(asked > 0);
});

test('the hive tells its log sink each row it logs, and a sink that throws stops nothing', async (t) => {
  const home = hiveDir(t);
  const hive = new HiveManager(() => home);
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  const seen = [];
  hive.logSink = (kind) => { seen.push(kind); throw new Error('boom'); };
  hive.appendLog({ kind: 'land-push', id: 'c1' });
  await hive.appends.flush();
  assert.ok(seen.includes('land-push'));
  assert.ok(hive.logTail(10).some((r) => r.kind === 'land-push'));
});
