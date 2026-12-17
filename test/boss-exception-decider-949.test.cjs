'use strict';

// Card 949: every "decide what happens" exception reaches Pikachu (the Decider), never Pichu.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const { BOSS_MAIL_KIND_LANE } = loadTs('src/shared/bossLane.ts');

// Kinds read from the real bossException call sites, so a renamed kind fails here.
const SRC = path.join(__dirname, '..', 'src', 'main');
const siteKinds = (file) =>
  [...fs.readFileSync(path.join(SRC, file), 'utf8').matchAll(/bossException\([^,]+,\s*'([^']+)'/g)].map((m) => m[1]);

// Kinds that still route by subject or default to the dispatcher; any other site kind must be in the lane map.
const SUBJECT_ROUTED = new Set(['review_loop', 'needs_boss', 'send-back', 'lime', 'unmerged', 'close', 'merge']);

test('the three cap call sites use kinds the lane map files under decider', () => {
  for (const [file, kind] of [['hiveRework.ts', 'send-back-cap'], ['hiveMerge.ts', 'gate-decline-cap'], ['hive.ts', 'design-round-cap']]) {
    assert.ok(siteKinds(file).includes(kind), file + ' no longer sends ' + kind);
    assert.equal(BOSS_MAIL_KIND_LANE[kind], 'decider');
  }
});

test('every bossException kind is a lane-map key or a known subject-routed kind', () => {
  for (const file of fs.readdirSync(SRC).filter((n) => n.endsWith('.ts'))) {
    for (const kind of siteKinds(file)) {
      assert.ok(kind in BOSS_MAIL_KIND_LANE || SUBJECT_ROUTED.has(kind), file + ': unrouted bossException kind ' + kind);
    }
  }
});

const CASES = [
  ['send-back-cap', 'held after 2 send-backs, decide what happens'],
  ['gate-decline-cap', 'the Camp gate declined b 3 times, decide what happens'],
  ['design-round-cap', 'design review still blocking after 5 rounds, decide what happens']
];

for (const [kind, text] of CASES) {
  test(`${kind} exception is delivered to the Decider, not the dispatcher`, async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-exc-949-'));
    t.after(() => rmTree(home));
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
    await hive.ensureAgent({ id: 'pichu-1', name: 'Pichu', provider: 'claude', cwd: home, isDispatcher: true });
    hive.setLiveAgentSource(() => []);
    hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'god-1', status: 'doing', dependsOn: [], createdAt: '2026-12-15T00:00:00Z' }]);
    assert.equal(hive.dispatcherId(), 'pichu-1');
    hive.bossException('c', kind, kind + ':1', 'c: ' + text, 'body');
    hive.routeOnce();
    const subjects = (id) => hive.inbox(id).map((m) => m.subject).join('\n');
    assert.match(subjects('god-1'), new RegExp(text.slice(0, 20)));
    assert.equal(subjects('pichu-1'), '');
  });
}
