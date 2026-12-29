'use strict';

// Card 4946 (rev 9 design F4, F5): the Boss mergeBranch tool runs the same rule hold and cover predicate as the gate,
// and the stored ruleChecks entry survives a tasks.json reload. mergeBranch({repo, worktree, branch, target, cardId, hiveRoot}):
// a card found in hiveRoot/tasks.json is checked; no cardId or an unresolved card skips the check with a log line (the Boss merging by hand).
// Refusal: {ok:false, ruleHold:true, error} with the same rule:line text the ff-merge skip carries.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const fx = require('../test-support/rule-check-fixture.cjs');
const { logRows } = require('../test-support/hive-log.cjs');

const { mergeBranch } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { defaultGit } = loadTs('src/main/harnessFfMerge.ts');
let rc = null;
try { rc = loadTs('src/main/ruleCheck.ts'); } catch { /* module under test */ }

const { RULE, BRANCH, BRANCH_REF, TARGET, WORKER, makeRepo, flipWindPush, card, git } = fx;

function setup(t, cards) {
  const m = makeRepo(t);
  const tip = flipWindPush(m.wt);
  const hiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rulecheck-hive-'));
  t.after(() => rmTree(hiveRoot));
  const writeTasks = (list) => fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks: list }));
  writeTasks(cards);
  return { ...m, tip, hiveRoot, writeTasks };
}

const entry = (repo) => {
  const held = rc.ruleHoldReason({ repo, targetRef: TARGET, branchRef: BRANCH_REF, ruleChecks: [], assignee: WORKER, git: defaultGit, run: fx.okRun });
  return { assignee: WORKER, ...held.entries[0] };
};
const merge = (s, over = {}) => mergeBranch({ repo: s.repo, worktree: s.wt, branch: BRANCH, target: TARGET, hiveRoot: s.hiveRoot, ...over });

test('F5 mergeBranch with a cardId and no entry is refused with the gate text and the target unmoved', (t) => {
  const s = setup(t, [card()]);
  const before = git(s.repo, 'rev-parse', TARGET);
  const r = merge(s, { cardId: 'task-4946-fixture' });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(r.error ?? '', /is held:/);
  assert.match(r.error ?? '', /project_combat_ai_planscore_scoring\.md:12/);
  assert.equal(git(s.repo, 'rev-parse', TARGET), before);
});

test('F5 mergeBranch with a cardId and a covering entry merges', (t) => {
  const s = setup(t, [card()]);
  s.writeTasks([card({ ruleChecks: [entry(s.repo)] })]);
  const r = merge(s, { cardId: 'task-4946-fixture' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(git(s.repo, 'rev-parse', TARGET), s.tip);
});

test('F5 mergeBranch lets through a name the project skips', (t) => {
  const s = setup(t, [card()]);
  fs.writeFileSync(path.join(s.hiveRoot, 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo: s.repo, ruleSkipNames: ['ScoreWindPush'] }]));
  assert.equal(merge(s, { cardId: 'task-4946-fixture' }).ok, true);
});

test('F5 no cardId, or a cardId that resolves to no card, merges and skips the check', (t) => {
  const a = setup(t, []);
  assert.equal(merge(a).ok, true, 'no cardId, empty ledger');
  const b = setup(t, [card()]);
  const r = merge(b, { cardId: 'no-such-card' });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('F4 a stored entry survives a tasks.json reload: still covers, assignee and diffDigest intact; a held card stays held with the same match list', (t) => {
  const s = setup(t, [card()]);
  const held1 = rc && rc.ruleHoldReason({ repo: s.repo, targetRef: TARGET, branchRef: BRANCH_REF, ruleChecks: [], assignee: WORKER, git: defaultGit, run: fx.okRun });
  assert.ok(held1, 'held before confirmation');
  const stored = entry(s.repo);
  s.writeTasks([card({ ruleChecks: [stored] })]);
  const reloaded = JSON.parse(fs.readFileSync(path.join(s.hiveRoot, 'tasks.json'), 'utf8')).tasks[0];
  assert.equal(reloaded.ruleChecks[0].assignee, WORKER);
  assert.match(reloaded.ruleChecks[0].diffDigest, /^[0-9a-f]{40}$/);
  assert.equal(rc.ruleHoldReason({ repo: s.repo, targetRef: TARGET, branchRef: BRANCH_REF, ruleChecks: reloaded.ruleChecks, assignee: reloaded.assignee, git: defaultGit, run: fx.okRun }), null);
  const held2 = rc.ruleHoldReason({ repo: s.repo, targetRef: TARGET, branchRef: BRANCH_REF, ruleChecks: [], assignee: WORKER, git: defaultGit, run: fx.okRun });
  assert.deepEqual(held2.matches, held1.matches, 'identical match list on a second evaluation');
});

test('F16 mergeBranch with a cardId holds on a dead link the branch adds, and a fixed link merges', (t) => {
  const s = setup(t, [card({ ruleChecks: [] })]);
  const dead = fx.commit(s.wt, { '.claude/rules/new.md': 'see [[dead_b]]\n' });
  s.writeTasks([card({ ruleChecks: [entry(s.repo)] })]);
  const run = (cmd, args) => {
    const dir = args[args.length - 1];
    const f = path.join(dir, '.claude/rules/new.md');
    const txt = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    return /\[\[dead_b\]\]/.test(txt) ? { status: 1, stdout: f + ':1: [[dead_b]]\n', stderr: '' } : { status: 0, stdout: '', stderr: '' };
  };
  const r = merge(s, { cardId: 'task-4946-fixture', wikilinkRun: run });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(r.error ?? '', /is held:/);
  assert.match(r.error ?? '', /dead_b/);
  fx.commit(s.wt, { '.claude/rules/new.md': 'see [[ok]]\n' });
  assert.ok(dead);
  s.writeTasks([card({ ruleChecks: [entry(s.repo)] })]);
  assert.equal(merge(s, { cardId: 'task-4946-fixture', wikilinkRun: run }).ok, true);
});

/** A merge against `<root>/hive`, where HiveManager reads its log: ledger is the raw tasks.json text, or null for no file. */
function mergeWithLedger(s, ledger, over) {
  const hiveRoot = path.join(s.hiveRoot, 'hive');
  fs.mkdirSync(hiveRoot);
  if (ledger !== null) fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), ledger);
  const r = merge(s, { hiveRoot, wikilinkRun: fx.okRun, ...over });
  return { r, rows: logRows(new HiveManager(() => s.hiveRoot)).filter((e) => e.kind === 'rule-check-skipped') };
}

for (const [name, ledger] of [['absent', null], ['not JSON', '{"tasks": [{"id": "task-49'], ['without a task list', '{}']]) {
  test('mergeBranch merges a diff that names a rule with one log row when tasks.json is ' + name, (t) => {
    const s = setup(t, [card()]);
    assert.match(merge(s, { cardId: 'task-4946-fixture' }).error ?? '', /is held:/, 'the diff names a recorded rule');
    const { r, rows } = mergeWithLedger(s, ledger, { cardId: 'task-4946-fixture' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'task-4946-fixture');
    assert.equal(rows[0].head, s.tip);
    assert.match(rows[0].reason, /^rule check skipped: .*tasks\.json/);
  });
}

test('mergeBranch writes no skip row when the ledger reads and has no such card', (t) => {
  const s = setup(t, [card()]);
  const { r, rows } = mergeWithLedger(s, JSON.stringify({ tasks: [card()] }), { cardId: 'no-such-card' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(rows, []);
});

test('mergeBranch merges with a log row when the rule check cannot run', (t) => {
  const s = setup(t, [card()]);
  for (const n of ['a', 'b', 'c']) fx.commit(s.wt, { ['.claude/rules/big_' + n + '.md']: 'x'.repeat(900 * 1024) + '\n' });
  const tip = git(s.wt, 'rev-parse', 'HEAD');
  const hiveRoot = path.join(s.hiveRoot, 'hive');
  fs.mkdirSync(hiveRoot);
  fs.copyFileSync(path.join(s.hiveRoot, 'tasks.json'), path.join(hiveRoot, 'tasks.json'));
  const r = merge(s, { cardId: 'task-4946-fixture', hiveRoot, wikilinkRun: fx.okRun });
  assert.equal(r.ok, true, JSON.stringify(r));
  const rows = logRows(new HiveManager(() => s.hiveRoot)).filter((e) => e.kind === 'rule-check-skipped');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'task-4946-fixture');
  assert.equal(rows[0].head, tip);
  assert.match(rows[0].reason, /^rule check skipped: .*over 2 MiB/);
});
