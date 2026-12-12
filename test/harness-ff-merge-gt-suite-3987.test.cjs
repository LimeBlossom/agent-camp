'use strict';

// Card task-20261211014931-3987: a GT (WWR) done merges only on Camp's own suite evidence for the exact base and
// candidate, never on the worker's reported test line. HoHo keeps the verbatim test-line check.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { evaluateAndExecuteFfMerge } = loadTs('src/main/harnessFfMerge.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};
const head = (dir, ref = 'HEAD') => git('-C', dir, 'rev-parse', ref);

const GEAR = 'EditMode: GravityTactics.Tests.EditMode.BattleUnitPanelTooltipTests.GearHover_ShowsName';
const GREEN = { ok: true, line: 'WWR gate: Core 812 tests, 0 failed; EditMode 1460 tests, 0 failed' };
const RED = { ok: false, reason: `WWR gate found regressions:\n- ${GEAR}`, failing: [GEAR] };
const WORKER_LINE = 'Tests: Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';

function floor(t, branchTarget = 'master') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-gt-suite-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'wwr');
  const wt = path.join(tmp, 'wwr-wt');
  git('init', '-q', '-b', branchTarget, repo);
  commit(repo, 'Core/Core.cs', 'core');
  const base = head(repo);
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'tepig/gear-tooltip', wt, branchTarget);
  commit(wt, 'Assets/Scripts/UI/BattleUnitPanel.cs', 'gear');
  return { repo, wt, base, tip: head(wt) };
}

const merge = (f, campSuite, extra = {}) => evaluateAndExecuteFfMerge({
  repo: f.repo, kind: 'GT', branch: 'tepig/gear-tooltip', worktree: f.wt, text: '', cardId: 'gear-tooltip', ...(campSuite ? { campSuite } : {}), ...extra
});
const evidence = (f, result = GREEN) => ({ repo: f.repo, base: f.base, candidate: f.tip, result });

test('a GT done with no evidence queues Camp\'s suite instead of reading a test line', (t) => {
  const f = floor(t);
  const out = merge(f);
  assert.ok(out.pendingSuite, `expected a queued suite: ${JSON.stringify(out)}`);
  assert.equal(out.pendingSuite.base, f.base);
  assert.equal(out.pendingSuite.candidate, f.tip);
  assert.equal(out.pendingSuite.target, 'master');
  assert.equal(head(f.repo, 'master'), f.base, 'nothing merged before the suite');
});

test('a GT worker\'s green test line alone never merges', (t) => {
  const f = floor(t);
  const out = merge(f, undefined, { text: WORKER_LINE });
  assert.ok(out.pendingSuite, `the worker line must not stand in for Camp's run: ${JSON.stringify(out)}`);
  assert.equal(head(f.repo, 'master'), f.base);
});

test('a GT done with green evidence for the exact pair merges with Camp\'s line', (t) => {
  const f = floor(t);
  const out = merge(f, evidence(f));
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.testLine, GREEN.line);
  assert.equal(head(f.repo, 'master'), f.tip);
});

test('a GT done with red evidence declines at gate 3 with the failing names verbatim', (t) => {
  const f = floor(t);
  const out = merge(f, evidence(f, RED), { text: WORKER_LINE });
  assert.equal(out.ok, false);
  assert.equal(out.pendingSuite, undefined);
  assert.equal(out.gate, 3, JSON.stringify(out));
  assert.deepEqual([...(out.failing ?? [])], [GEAR]);
  assert.ok(out.reason.includes(GEAR), out.reason);
  assert.equal(head(f.repo, 'master'), f.base, 'nothing merged');
});

test('green GT evidence for an old base reruns on the moved target', (t) => {
  const f = floor(t);
  commit(f.repo, 'Core/Moved.cs', 'target moved after the suite');
  const moved = head(f.repo);
  const out = merge(f, evidence(f));
  assert.ok(out.pendingSuite, JSON.stringify(out));
  assert.equal(out.pendingSuite.base, moved);
  assert.equal(head(f.repo, 'master'), moved);
});

test('HoHo is unchanged: a done with no test line still declines on the test line', (t) => {
  const f = floor(t, 'main');
  const out = evaluateAndExecuteFfMerge({ repo: f.repo, kind: 'HoHo', branch: 'tepig/gear-tooltip', worktree: f.wt, text: '', cardId: 'hoho' });
  assert.equal(out.pendingSuite, undefined);
  assert.equal(out.gate, 3);
  assert.equal(out.cause, 'tests');
});
