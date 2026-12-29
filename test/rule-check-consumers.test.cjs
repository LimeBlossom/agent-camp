'use strict';

require('../test-support/fixture-identity.cjs');

// Card 4946: a worker's done held on recorded rules, through the real router: held-dones.json, the worker's mail, the replay.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const fx = require('../test-support/rule-check-fixture.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { defaultGit, handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { RULE, CS, CS_TEXT, WORKER, TARGET, git, makeRepo, flipWindPush, commit, card, doneMsg, okRun } = fx;

const ID = 'task-4946-fixture';
const RECORDED_BRANCH = 'rescue/earlier-work';
const KNOB_RULE = '.claude/rules/knob.md';
const twoRules = { baseFiles: { [KNOB_RULE]: 'Tune `UnrelatedKnob` sparingly.\n' } };
const flipBoth = (wt) => commit(wt, { [CS]: CS_TEXT.replace('ScoreWindPush = true', 'ScoreWindPush = false').replace('UnrelatedKnob = 3', 'UnrelatedKnob = 4') });

async function floor(t, opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rule-consumers-'));
  t.after(() => rmTree(home));
  const m = makeRepo(t, opts.repo);
  const tip = (opts.change ?? flipWindPush)(m.wt);
  const mk = async () => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
    await hive.ensureAgent({ id: WORKER, name: 'Charm', provider: opts.provider ?? 'claude', cwd: home });
    await hive.ensureAgent({ id: 'squirtle', name: 'Squirtle', provider: 'claude', cwd: home });
    if (opts.reviewer) await hive.ensureAgent({ id: 'rowlet', name: 'Rowlet', provider: 'claude', cwd: home, role: 'Code Reviewer' });
    // With no git named here the evaluation runs in the real merge child, as it does in the app.
    hive.setFfMergeDeps({ repos: { GT: '', HoHo: '', Camp: m.repo }, ...(opts.child ? {} : { git: defaultGit }), wikilinkRun: okRun, ...opts.deps });
    if (opts.mergeReviewer) hive.setMergeReviewer(opts.mergeReviewer);
    if (opts.reviewer === 'archived') {
      const file = path.join(home, 'hive', 'registry.json');
      const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
      reg.agents.rowlet.archived = true;
      fs.writeFileSync(file, JSON.stringify(reg));
    }
    return hive;
  };
  let hive = await mk();
  fs.writeFileSync(path.join(home, 'hive', 'projects.json'), JSON.stringify([opts.project ? { name: 'WWR', repo: m.repo, ...opts.project } : { name: 'PokeCamp', repo: null }]));
  hive.writeTasks([{ ...card({ status: 'doing', ...(typeof opts.card === 'function' ? opts.card(m) : opts.card) }), title: 'T', dependsOn: [], priority: 'medium', tests: false, brief: 'did it', createdAt: '2026-12-13T10:00:00.000Z' }]);
  const outbox = path.join(home, 'hive', 'agents', WORKER, 'outbox');
  let n = 0;
  const put = (msg) => fs.writeFileSync(path.join(outbox, `${++n}.json`), JSON.stringify(msg));
  const f = {
    ...m, tip, get hive() { return hive; },
    restart: async () => { hive = await mk(); },
    done: (head = tip) => put({ ...doneMsg(head), ...opts.done }),
    patch: (body) => put({ to: 'harness', act: 'task-patch', body: { id: ID, ...body } }),
    projects: (list) => fs.writeFileSync(path.join(home, 'hive', 'projects.json'), JSON.stringify(list)),
    pass: async () => { hive.routeOnce(); await hive.routeSettled(); },
    card: () => hive.cardRecord(ID),
    mail: () => hive.inbox(WORKER).filter((x) => /recorded rules/.test(x.subject)),
    held: () => hive.logTail(2000).filter((e) => e.kind === 'done-held-rules'),
    skipped: () => hive.logTail(2000).filter((e) => e.kind === 'rule-check-skipped'),
    // Past the rule hold: the router parks the card and queues its merge suite.
    passed: () => hive.logTail(2000).filter((e) => e.kind === 'suite-queued').length
  };
  return f;
}

test('a done on changed rule code is held: the worker gets the rules and the call, the Boss gets nothing', async (t) => {
  const f = await floor(t);
  const before = git(f.repo, 'rev-parse', TARGET);
  f.done(); await f.pass(); await f.pass();
  assert.equal(f.mail().length, 1, JSON.stringify(f.hive.inbox(WORKER)));
  assert.match(f.mail()[0].body, /project_combat_ai_planscore_scoring\.md:12/);
  assert.match(f.mail()[0].body, /"ruleCheck":\["\.claude\/rules\/project_combat_ai_planscore_scoring\.md"\]/);
  assert.equal(f.hive.inbox('god-1').length, 0, JSON.stringify(f.hive.inbox('god-1')));
  assert.equal(f.passed(), 0);
  assert.equal(f.card().status, 'doing', 'not parked');
  assert.equal(f.hive.tasks().tasks.length, 1, 'no review card');
  assert.equal(git(f.repo, 'rev-parse', TARGET), before);
});

// These cards open their review with no merge step first, so the hold has to come before that too.
const SENT_BACK_HEAD = '1'.repeat(40);
for (const [name, opts] of [
  ['an approval-gated card', { reviewer: true, card: { approvalRequired: true } }],
  ['a sent-back card', { reviewer: true, card: { sentBackHead: SENT_BACK_HEAD } }],
  ['an approval-gated card judged in the merge child', { reviewer: true, child: true, card: { approvalRequired: true } }],
  ['a card whose only reviewer is archived', { reviewer: 'archived' }],
  // The card types no branch and the done names none: only an earlier done's record does (branchOnlyRecorded).
  ['a card whose branch only an earlier done names', { reviewer: true, done: { body: 'The rework is finished.' }, card: (m) => { git(m.wt, 'branch', '-m', RECORDED_BRANCH); return { branch: undefined, resolvedBranch: RECORDED_BRANCH }; } }]
]) {
  const reviews = (f) => f.hive.tasks().tasks.filter((c) => c.id !== ID);
  test(`${name} is held before its review card opens, and the confirmation opens it`, async (t) => {
    const f = await floor(t, opts);
    const before = git(f.repo, 'rev-parse', TARGET);
    f.done(); await f.pass(); await f.pass();
    assert.equal(f.mail().length, 1, JSON.stringify(f.hive.inbox(WORKER)));
    assert.ok(f.card().ruleHold);
    assert.equal(reviews(f).length, 0, 'no review card while held');
    assert.equal(f.card().review, undefined);
    f.patch({ ruleCheck: [RULE], notesAppend: 'still true' });
    await f.pass(); await f.pass(); await f.pass();
    assert.equal(f.held().length, 1, 'held once');
    assert.ok(f.card().review, 'the review opened');
    assert.equal(reviews(f).length, opts.reviewer === 'archived' ? 0 : 1);
    assert.equal(git(f.repo, 'rev-parse', TARGET), before, 'nothing merged before the review');
    assert.equal(f.hive.logTail(2000).filter((e) => e.kind === 'merge-eval-child-failed').length, 0);
  });

  test(`${name} that touches no named code goes straight to its review`, async (t) => {
    const f = await floor(t, { ...opts, change: (wt) => commit(wt, { 'Core/Other.cs': 'class Other { int Spare = 1; }\n' }) });
    const before = git(f.repo, 'rev-parse', TARGET);
    f.done(); await f.pass();
    assert.equal(f.mail().length, 0);
    assert.ok(f.card().review);
    assert.equal(git(f.repo, 'rev-parse', TARGET), before, 'nothing merged before the review');
  });
}

test('a plain card held on rules carries no merge-review stamp to replay at the next start', async (t) => {
  // A new file keeps the done out of the small-done path, which never stamps.
  const f = await floor(t, { reviewer: true, change: (wt) => { commit(wt, { 'Core/New.cs': 'class New { }\n' }); return flipWindPush(wt); } });
  f.done(); await f.pass(); await f.pass();
  assert.equal(f.mail().length, 1);
  assert.equal(f.card().review, undefined);
});

// A loose name stands in for DisplayName: a rule mentions it, a changed declaration carries it.
const LOOSE_RULE = '.claude/rules/loose.md';
const loose = { repo: { baseFiles: { [LOOSE_RULE]: 'Never show the `DisplayName` twice.\n', 'Core/Unit.cs': 'class Unit { \n    public string DisplayName = "a";\n}\n' } }, change: (wt) => commit(wt, { 'Core/Unit.cs': 'class Unit { \n    public string DisplayName = "b";\n}\n' }) };

test('a name the project skips does not hold a done: the WWR default, in place and in the merge child', async (t) => {
  for (const child of [false, true]) {
    const f = await floor(t, { ...loose, child, project: {} });
    f.done(); await f.pass(); await f.pass();
    assert.equal(f.held().length, 0, `child ${child}`);
    assert.equal(f.hive.logTail(2000).filter((e) => e.kind === 'merge-eval-child-failed').length, 0);
  }
  const other = await floor(t, { ...loose });
  other.done(); await other.pass();
  assert.equal(other.held().length, 1, 'a repo with no such setting still holds');
});

test('ruleSkipNames is read live: an edit to projects.json lets a held done go with no restart', async (t) => {
  const f = await floor(t, { ...loose, project: { ruleSkipNames: [] } });
  f.done(); await f.pass(); await f.pass();
  assert.equal(f.held().length, 1, '[] skips nothing, default included');
  assert.equal(f.passed(), 0);
  f.projects([{ name: 'WWR', repo: f.repo, ruleSkipNames: ['DisplayName'] }]);
  await f.pass(); await f.pass(); await f.pass();
  assert.equal(f.passed(), 1);
  assert.equal(f.held().length, 1, 'held once');
});

test('a bad ruleSkipNames value uses the default, and a hold says so', async (t) => {
  for (const bad of ['DisplayName', ['Unit Type'], [7], {}]) {
    const f = await floor(t, { ...loose, project: { ruleSkipNames: bad } });
    f.done(); await f.pass();
    assert.equal(f.held().length, 0, JSON.stringify(bad));
  }
  const f = await floor(t, { project: { ruleSkipNames: 'DisplayName' } });
  f.done(); await f.pass();
  assert.match(f.mail()[0].body, /ruleSkipNames of WWR in projects\.json is not a list of code names, so its default is used/);
});

test('a done that touches no named code is not held', async (t) => {
  const f = await floor(t, { change: (wt) => commit(wt, { 'Core/Other.cs': 'class Other { int Spare = 1; }\n' }) });
  f.done(); await f.pass();
  assert.equal(f.mail().length, 0);
  assert.equal(f.card().ruleHold, undefined);
  assert.equal(f.passed(), 1);
});

// A done past a stale accept needs the reviewer first: the merge child's pending pass and a held done's replay both see the stale accept.
const pastStaleAccept = (last) => {
  const calls = [];
  return {
    calls,
    opts: {
      reviewer: true, child: true,
      mergeReviewer: {
        reviewStatus: () => ({ state: 'none' }),
        reviewBranch: async (o) => { calls.push(o.head); return { ok: true, head: o.head, findings: [], blocking: [], nonBlocking: [], text: '' }; }
      },
      change: (wt) => { commit(wt, { 'Core/First.cs': 'class First { }\n' }); return last(wt); },
      card: (m) => ({ reviewPassed: { branch: fx.BRANCH, head: git(m.wt, 'rev-parse', 'HEAD~1'), at: '2026-12-13T09:00:00.000Z', by: 'rowlet' } })
    }
  };
};

test('a done past a stale accept opens its review card with no merge review, judged in the merge child', async (t) => {
  const { calls, opts } = pastStaleAccept((wt) => commit(wt, { 'Core/Other.cs': 'class Other { int Spare = 1; }\n' }));
  const f = await floor(t, opts);
  f.done(); await f.pass(); await f.pass(); await f.pass();
  assert.equal(f.mail().length, 0);
  assert.equal(f.card().reviewPassed, undefined, 'the stale accept is dropped');
  assert.equal(f.hive.tasks().tasks.filter((c) => c.id !== ID).length, 1, 'the review card opened');
  assert.deepEqual(calls, [], 'no merge review before the review card');
  assert.equal(f.hive.logTail(2000).filter((e) => e.kind === 'merge-eval-child-failed').length, 0);
});

test('a done past a stale accept held on its rules opens its review card after the confirmation, with no merge review', async (t) => {
  const { calls, opts } = pastStaleAccept(flipWindPush);
  const f = await floor(t, opts);
  f.done(); await f.pass(); await f.pass();
  assert.equal(f.mail().length, 1, JSON.stringify(f.hive.inbox(WORKER)));
  assert.equal(f.hive.tasks().tasks.length, 1, 'no review card while held');
  f.patch({ ruleCheck: [RULE], notesAppend: 'still true' });
  await f.pass(); await f.pass(); await f.pass();
  assert.equal(f.held().length, 1, 'held once');
  assert.equal(f.card().reviewPassed, undefined, 'the stale accept is dropped');
  assert.equal(f.hive.tasks().tasks.filter((c) => c.id !== ID).length, 1, 'the review card opened');
  assert.deepEqual(calls, [], 'no merge review before the review card');
});

// An accepted done replays (on the accept, or at Camp start) after its branch gained a commit the reviewer never saw. The
// hand-off to review released the card's assignee, and its worker still answers the hold.
test('a replayed accept is held on its rules when its branch moved, and the confirmation opens its review', async (t) => {
  const { calls, opts } = pastStaleAccept(flipWindPush);
  const f = await floor(t, opts);
  const passed = { ...f.card().reviewPassed, repo: f.repo, worktree: f.wt, target: TARGET };
  f.hive.patchTask(ID, { reviewPassed: passed, review: { by: 'rowlet', head: passed.head, requestedAt: passed.at, done: { from: WORKER, subject: `${ID} done`, body: `Done on branch ${fx.BRANCH}.` } } });
  assert.equal(f.card().assignee, '', 'released');
  const reviews = () => f.hive.tasks().tasks.filter((c) => c.id !== ID).length;
  // The done's prechecks and git reads each take a pass; the cap only ends a run that never gets there.
  const passUntil = async (there) => { for (let i = 0; i < 20 && !there(); i++) await f.pass(); };
  f.hive.replayReviewedDone(ID);
  await passUntil(() => f.held().length || reviews());
  assert.equal(f.held().length, 1, 'held before its review');
  assert.equal(f.mail().length, 1);
  assert.equal(reviews(), 0, 'no review card while held');
  f.patch({ ruleCheck: [RULE], notesAppend: 'still true' });
  await passUntil(reviews);
  assert.equal(f.held().length, 1, 'held once');
  assert.equal(reviews(), 1, 'the review card opened');
  assert.equal(f.card().reviewPassed, undefined, 'the stale accept is dropped');
  assert.deepEqual(calls, [], 'no merge review before the review card');
  assert.equal(f.hive.logTail(2000).filter((e) => e.kind === 'done-written-at-fallback').length, 0);
});

test('the confirmation replays the held done once, with no second finish_card, also after a restart', async (t) => {
  for (const restart of [false, true]) {
    const f = await floor(t);
    f.done(); await f.pass();
    if (restart) await f.restart();
    f.patch({ ruleCheck: [RULE], notesAppend: 'flipped on purpose; line 12 still describes the switch' });
    await f.pass(); await f.pass(); await f.pass();
    assert.equal(f.passed(), 1, `restart ${restart}`);
    assert.equal(f.held().length, 1, 'held once');
  }
});

test('confirming one of two rules keeps the done held', async (t) => {
  const f = await floor(t, { repo: twoRules, change: flipBoth });
  f.done(); await f.pass();
  f.patch({ ruleCheck: [RULE], notesAppend: 'still true' }); await f.pass(); await f.pass();
  assert.equal(f.passed(), 0);
  f.patch({ ruleCheck: [KNOB_RULE], notesAppend: 'still true' }); await f.pass(); await f.pass();
  assert.equal(f.passed(), 1);
});

test('updating the rule on the branch replays the done with no confirmation', async (t) => {
  const f = await floor(t);
  f.done(); await f.pass();
  commit(f.wt, { [RULE]: fx.ruleText().replace('is on (true today', 'is off (false today') });
  await f.pass(); await f.pass();
  assert.equal(f.held().length, 1);
  assert.equal(f.passed(), 1);
});

test('a confirmation does not pass to the next worker', async (t) => {
  const f = await floor(t);
  f.done(); await f.pass();
  f.hive.patchTask(ID, { ruleChecks: f.card().ruleHold.entries.map((e) => ({ ...e, assignee: WORKER })) });
  f.hive.patchTask(ID, { assignee: '', releasedBy: WORKER });
  f.hive.patchTask(ID, { assignee: WORKER });
  assert.equal(f.card().ruleChecks.length, 1, 'a hand-off and back keeps it');
  f.hive.patchTask(ID, { assignee: 'squirtle' });
  assert.equal(f.card().ruleChecks, undefined);
  assert.equal(f.card().ruleHold, undefined);
});

test('a Boss close on unconfirmed rules tells the worker how to clear it, and the confirmed close is not held', async (t) => {
  const f = await floor(t);
  f.hive.autoFfMergeOnDone(WORKER, { ...doneMsg(f.tip), from: WORKER }, undefined, true);
  assert.equal(f.mail().length, 1);
  assert.match(f.mail()[0].body, /send mcp__camp__finish_card again/, 'no done is held to replay');
  f.patch({ ruleCheck: [RULE], notesAppend: 'still true' }); await f.pass();
  f.hive.autoFfMergeOnDone(WORKER, { ...doneMsg(f.tip), from: WORKER }, undefined, true);
  assert.equal(f.held().length, 1);
});

for (const [provider, prefix] of [['claude', 'mcp__camp__'], ['antigravity', 'mcp_camp_']]) {
  test(`the hold mail names the tools as a ${provider} worker calls them`, async (t) => {
    const f = await floor(t, { provider });
    f.done(); await f.pass();
    assert.ok(f.mail()[0].body.includes(`For those still true: ${prefix}patch_my_card {`), f.mail()[0].body);
    f.hive.autoFfMergeOnDone(WORKER, { ...doneMsg(f.tip), from: WORKER }, undefined, true);
    assert.ok(f.mail().some((m) => m.body.includes(`send ${prefix}finish_card again`)), JSON.stringify(f.mail()));
  });
}

test('a close whose work landed by cherry-pick is not a rule hold', (t) => {
  const { repo, wt } = makeRepo(t);
  const tip = flipWindPush(wt);
  git(repo, 'cherry-pick', '-x', tip);
  const closeAttestedMerges = [{ sha: git(repo, 'rev-parse', 'HEAD'), repo, target: TARGET }];
  const r = handleHarnessFfMerge(WORKER, doneMsg(tip), [card({ status: 'doing', closeAttestedMerges })], { repos: { GT: '', HoHo: '', Camp: repo }, wikilinkRun: okRun }, undefined, true);
  assert.equal(r?.alreadyMerged, true, JSON.stringify(r));
  assert.equal(r?.ruleHold, undefined);
});

// A check that cannot run never stops a merge, but it is logged: one row per card, head and reason, however often it is judged.
const gitFails = (match) => (cwd, args, ...rest) => (match(args) ? { status: 1, stdout: '', stderr: 'boom' } : defaultGit(cwd, args, ...rest));
const bigRules = (wt) => {
  for (const n of ['a', 'b', 'c']) commit(wt, { ['.claude/rules/big_' + n + '.md']: 'x'.repeat(900 * 1024) + '\n' });
  return flipWindPush(wt);
};
for (const [name, opts, reason] of [
  ['the rule list cannot be read', { deps: { git: gitFails((a) => a[0] === 'ls-tree' && a.includes('.claude/rules')) } }, /^rule check skipped: .*ls-tree exited 1/],
  ['the rule texts cannot be read', { deps: { git: gitFails((a) => a[0] === 'cat-file' && a[1] === '--batch') } }, /^rule check skipped: .*cat-file exited 1/],
  ['check-wikilinks cannot run', { change: (wt) => commit(wt, { '.claude/rules/new.md': 'see [[dead_b]]\n' }), deps: { wikilinkRun: () => ({ status: 2, stdout: '', stderr: 'usage' }) } }, /^wikilink check skipped: .*status 2/],
  ['the rules are too large, judged in the merge child', { child: true, change: bigRules }, /^rule check skipped: .*over 2 MiB/]
]) {
  for (const gated of [false, true]) {
    test(`a done passes with one log row when ${name}${gated ? ', before its review card' : ''}`, async (t) => {
      const f = await floor(t, { ...opts, ...(gated ? { reviewer: true, card: { approvalRequired: true } } : {}) });
      f.done(); await f.pass(); await f.pass(); await f.pass();
      assert.equal(f.held().length, 0);
      assert.equal(f.mail().length, 0);
      if (gated) assert.ok(f.card().review, 'the review opened');
      else assert.equal(f.passed(), 1);
      const rows = f.skipped();
      assert.equal(rows.length, 1, JSON.stringify(rows));
      assert.equal(rows[0].id, ID);
      assert.equal(rows[0].head, f.tip);
      assert.match(rows[0].reason, reason);
      assert.doesNotMatch(JSON.stringify(f.card()), /check skipped/, 'nothing on the card');
      assert.equal(f.hive.logTail(2000).filter((e) => e.kind === 'merge-eval-child-failed').length, 0);
    });
  }
}

test('a done goes on to its review with one log row when the check before the review throws', async (t) => {
  const f = await floor(t, { reviewer: true, card: { approvalRequired: true } });
  const wakeCards = f.hive.wakeCardsForDone;
  let threw = 0;
  f.hive.wakeCardsForDone = function (from, msg, ...rest) {
    if (msg.beforeReview) { threw++; throw new Error('forced'); }
    return wakeCards.call(this, from, msg, ...rest);
  };
  f.done(); await f.pass(); await f.pass();
  assert.ok(threw > 0, 'the check threw');
  assert.ok(f.card().review, 'the review opened');
  assert.equal(f.held().length, 0);
  assert.equal(f.mail().length, 0);
  assert.deepEqual(f.skipped().map(({ id, head, reason }) => ({ id, head, reason })), [{ id: ID, head: f.tip, reason: 'rule check before review threw: forced' }]);
});
