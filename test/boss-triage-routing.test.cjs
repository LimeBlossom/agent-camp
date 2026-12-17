'use strict';

// Boss holds that have a next step Camp can take itself are routed there, not left for a mail nobody repeats.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { classifyBossHold, openBossHolds, bossHoldsSection } = loadTs('src/shared/bossHold.ts');
const { approvalSourceOf, approvalAskBody, rebaseInstruction } = loadTs('src/main/bossHoldRouting.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { computeWaitingOn } = loadTs('src/shared/waitingOn.ts');
const { bossCompactResumeText } = loadTs('src/shared/hiveNudge.ts');

const hold = (reason) => ({ bossTriage: { at: '2026-12-09T00:00:00Z', reason } });
const SHA = 'a'.repeat(40);
const passed = { repo: '/r', worktree: '/r/w', branch: 'feat', target: 'main', head: SHA };

test('classifyBossHold names the cause from a legacy reason', () => {
  assert.equal(classifyBossHold(hold("tokens.net is higher, so the merge needs Lime's approval")), 'approval');
  assert.equal(classifyBossHold(hold("the card needs Lime's approval")), 'approval');
  assert.equal(classifyBossHold(hold('held head is a tests-only head, not the implementation')), 'tests-head');
  assert.equal(classifyBossHold(hold('the fast-forward was refused: main moved')), 'stale-branch');
  assert.equal(classifyBossHold(hold('merge-base is abc1234 and def5678 is now the target')), 'stale-branch');
  assert.equal(classifyBossHold(hold('the done names sha 1234567 which is not an ancestor of the branch')), 'stale-branch');
  assert.equal(classifyBossHold(hold('the reviewer cannot judge the art direction')), 'boss');
  assert.equal(classifyBossHold({}), 'boss');
});

test('classifyBossHold: a cause passed by the writer wins over the prose', () => {
  assert.equal(classifyBossHold(hold('anything'), 'approval'), 'approval');
});

test('approval hold becomes a Lime ask the patch planner accepts, and the card waits on Lime not the Boss', () => {
  const card = { id: 'c1', title: 'Thing', status: 'doing', assignee: 'w1', tokens: { net: 'higher' }, review: { by: 'r' }, bossTriage: { at: 'x', reason: 'r' }, reviewPassed: { ...passed, step: 1 } };
  const action = approvalSourceOf(card, {});
  assert.equal(action.head, SHA);
  const body = approvalAskBody(card, { reason: "tokens.net is higher, so the merge needs Lime's approval", netHigher: true, action });
  assert.equal(body.humanQAAppend.tokensAsk, true);
  assert.match(body.humanQAAppend.q, /Reply \*\*good\*\* to merge/);
  const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: [card], now: '2026-12-15T00:00:00Z', body });
  assert.equal(plan.ok, true, plan.reason);
  const next = { ...card, ...plan.patch, review: undefined, bossTriage: undefined };
  assert.ok(next.approveAction, 'the same approveAction ask_lime writes');
  const waits = computeWaitingOn(next, [next]).map((w) => w.kind);
  assert.ok(waits.includes('lime'), waits.join());
  assert.ok(!waits.includes('boss-triage'), waits.join());
});

test('approval hold with no merge to run is a yes/no ask', () => {
  const card = { id: 'c2', title: 'Image', status: 'doing', assignee: 'w1' };
  assert.equal(approvalSourceOf(card, {}), undefined);
  const body = approvalAskBody(card, { reason: "the card needs Lime's approval", netHigher: false });
  assert.equal(body.humanQAAppend.answers, 'yes_no');
  assert.equal(body.approveAction, undefined);
  const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: [card], now: '2026-12-15T00:00:00Z', body });
  assert.equal(plan.ok, true, plan.reason);
});

test('approvalSourceOf takes the reviewer hint over reviewPassed', () => {
  const a = approvalSourceOf({ reviewPassed: passed }, { branch: 'other', head: 'b'.repeat(40) });
  assert.equal(a.branch, 'other');
  assert.equal(a.head, 'b'.repeat(40));
  assert.equal(a.repo, '/r');
});

test('rebaseInstruction tells the worker to rebase and resend', () => {
  const t = rebaseInstruction('c3', 'the fast-forward was refused', 'feat');
  assert.match(t, /Rebase/);
  assert.match(t, /new done/);
  assert.match(t, /full SHA/);
});

test('hold section lists only Boss-actionable holds and counts the ones waiting on Lime', () => {
  const at = '2026-12-09T00:00:00Z';
  const open = [{ q: 'ok?', ts: at }];
  const tasks = [
    { id: 'a', status: 'todo', title: 'Needs ruling', bossTriage: { at, reason: 'reviewer cannot judge art' } },
    { id: 'b', status: 'todo', title: 'Lime has ask', humanQA: open, bossTriage: { at, reason: 'merge needs approval', waitingOn: 'lime' } },
    { id: 'c', status: 'todo', title: 'Legacy lime hold', humanQA: open, bossTriage: { at, reason: "the card needs Lime's approval" } },
    { id: 'd', status: 'todo', title: 'Lime no ask', bossTriage: { at, reason: 'x', waitingOn: 'lime' } }
  ];
  const s = bossHoldsSection(openBossHolds(tasks), Date.parse('2026-12-10T00:00:00Z'));
  assert.match(s, /- a \(/);
  assert.match(s, /- d \(.*ask Lime/);
  assert.doesNotMatch(s, /- b \(|- c \(/);
  assert.match(s, /2 cards wait on Lime's approval \(asks open\); nothing to do\./);
  const only = bossHoldsSection(openBossHolds(tasks.slice(1, 3)), 0);
  assert.doesNotMatch(only, /waits on your ruling/);
  assert.match(only, /2 cards wait on Lime/);
});

test('openBossHolds lists open held cards oldest first and skips done ones', () => {
  const tasks = [
    { id: 'b', status: 'todo', title: 'B', bossTriage: { at: '2026-12-11T00:00:00Z', reason: 'rb' } },
    { id: 'a', status: 'todo', title: 'A', bossTriage: { at: '2026-12-09T00:00:00Z', reason: 'ra' } },
    { id: 'd', status: 'done', title: 'D', bossTriage: { at: '2026-12-01T00:00:00Z', reason: 'rd' } },
    { id: 'n', status: 'todo', title: 'N' }
  ];
  assert.deepEqual(openBossHolds(tasks).map((h) => h.id), ['a', 'b']);
  assert.equal(openBossHolds([{ id: 'x', status: 'todo', bossTriage: { at: '2026-12-09T00:00:00Z' } }])[0].reason, 'no reason recorded');
});

test('post-compact resume lists each hold with id, age, title and reason; none adds nothing', () => {
  const holds = openBossHolds([{ id: 'a', status: 'todo', title: 'Alpha card', bossTriage: { at: '2026-12-09T00:00:00Z', reason: 'needs a ruling' } }]);
  const section = bossHoldsSection(holds, Date.parse('2026-12-14T00:00:00Z'));
  assert.match(section, /- a \(.*5d.*\) Alpha card: needs a ruling/);
  assert.equal(bossHoldsSection([], 0), '');
  const withHolds = bossCompactResumeText('/x/agents/god', section);
  assert.ok(withHolds.includes('Alpha card: needs a ruling'));
});
