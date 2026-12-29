'use strict';

// Card 4946: the merge gate holds a card whose diff changes code a recorded rule names (src/main/ruleCheck.ts).
//   ruleHoldReason({repo, targetRef, branchRef, ruleChecks, assignee, git, run, log}) -> {reason, matches, entries, wikilink?} | null
// A match is a name the rule backticks that the diff declares or assigns on a removed line; a mere use never holds.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./../test-support/load-ts.cjs');
const fx = require('../test-support/rule-check-fixture.cjs');

const { defaultGit, handleHarnessFfMerge, APPROVAL_PENDING } = loadTs('src/main/harnessFfMerge.ts');
let rc = null;
try { rc = loadTs('src/main/ruleCheck.ts'); } catch { /* the module is the thing under test */ }
const mod = () => { assert.ok(rc && typeof rc.ruleHoldReason === 'function', 'src/main/ruleCheck.ts must export ruleHoldReason'); return rc; };

const { RULE, OTHER_RULE, CS, CS_TEXT, BRANCH, BRANCH_REF, WORKER, TARGET, git, commit, makeRepo, flipWindPush, ruleText, card, doneMsg, okRun } = fx;

const hold = (repo, over = {}) => mod().ruleHoldReason({ repo, targetRef: TARGET, branchRef: BRANCH_REF, ruleChecks: [], assignee: WORKER, git: defaultGit, run: okRun, ...over });
const entryFor = (repo, over = {}) => {
  const entry = hold(repo)?.entries.find((e) => e.path === RULE);
  assert.ok(entry, 'the fixture must be held first');
  return { assignee: WORKER, ...entry, ...over };
};

// ---- F2 / F12: open merge, rule names a changed ident ----

test('F2 flipping ScoreWindPush holds with the rule file and line 12 listed', (t) => {
  const { repo, wt } = makeRepo(t);
  flipWindPush(wt);
  const r = hold(repo);
  assert.ok(r, 'must hold');
  assert.ok(r.matches.some((m) => m.path === RULE && m.line === 12 && m.ident === 'ScoreWindPush'), JSON.stringify(r.matches));
  assert.match(r.reason, /project_combat_ai_planscore_scoring\.md:12/);
  assert.ok(!r.matches.some((m) => m.path === OTHER_RULE), 'the unrelated rule is not listed');
});

test('F2 a card touching no named identifier passes untouched', (t) => {
  const { repo, wt } = makeRepo(t);
  commit(wt, { 'Core/Other.cs': 'class Other { int Spare = 1; }\n' });
  assert.equal(hold(repo), null);
});

test('F2 a repo without .claude/rules passes (the check is not project gated)', (t) => {
  const { repo, wt } = makeRepo(t, { rules: false });
  flipWindPush(wt);
  assert.equal(hold(repo), null);
});

test('F12 the rule side decides: backticked ScoreWindPush matches, prose "state" does not', (t) => {
  const { repo, wt } = makeRepo(t);
  commit(wt, { [CS]: CS_TEXT.replace('int state = 0', 'int state = 1') });
  assert.equal(hold(repo), null, 'prose word state in the rule is not a candidate');
});

test('F12 a flipped line yields the identifier from the removed side', (t) => {
  const { repo, wt } = makeRepo(t);
  commit(wt, { [CS]: CS_TEXT.replace('    public const bool ScoreWindPush = true;\n', '') });
  const r = hold(repo);
  assert.ok(r && r.matches.some((m) => m.ident === 'ScoreWindPush'), 'a removed-only line still names the ident');
});

test('F12 rule-file diff lines never self-match and a binary or .meta file is ignored', (t) => {
  const { repo, wt } = makeRepo(t);
  commit(wt, { [RULE]: ruleText('Extra note on ' + String.fromCharCode(96) + 'ScoreWindPush' + String.fromCharCode(96) + '.\n') });
  assert.equal(hold(repo), null, 'editing only the rule file does not hold on itself');
  fs.writeFileSync(path.join(wt, 'blob.bin'), Buffer.from([0, 1, 2, 83, 99, 111, 114, 101, 87, 105, 110, 100, 80, 117, 115, 104, 0]));
  git(wt, 'add', 'blob.bin');
  commit(wt, { [CS + '.meta']: 'ScoreWindPush: 1\n' });
  assert.equal(hold(repo), null, 'binary and .meta hunks do not supply idents');
});

// ---- F3: cover predicate ----

test('F3 an entry equal in assignee, blob, idents and diffDigest covers the match', (t) => {
  const { repo, wt } = makeRepo(t);
  flipWindPush(wt);
  assert.equal(hold(repo, { ruleChecks: [entryFor(repo)] }), null);
});

for (const [name, mutate] of [
  ['assignee', (e) => ({ ...e, assignee: 'someone-else' })],
  ['ruleBlob', (e) => ({ ...e, ruleBlob: 'a'.repeat(40) })],
  ['ident set', (e) => ({ ...e, idents: [...e.idents, 'ExtraIdent'] })],
  ['diffDigest', (e) => ({ ...e, diffDigest: 'b'.repeat(40) })],
  ['missing assignee (legacy)', (e) => { const { assignee, ...rest } = e; return rest; }],
  ['missing diffDigest (legacy)', (e) => { const { diffDigest, ...rest } = e; return rest; }]
]) {
  test('F3 an entry whose ' + name + ' differs re-holds', (t) => {
    const { repo, wt } = makeRepo(t);
    flipWindPush(wt);
    const r = hold(repo, { ruleChecks: [mutate(entryFor(repo))] });
    assert.ok(r, 'must hold');
    assert.match(r.reason, /planscore_scoring\.md:12/);
  });
}

test('F3 same idents with a different changed value is a new diffDigest and re-holds', (t) => {
  const { repo, wt } = makeRepo(t);
  flipWindPush(wt, 'false');
  const confirmed = entryFor(repo);
  commit(wt, { [CS]: CS_TEXT.replace('ScoreWindPush = true', 'ScoreWindPush = maybe') });
  assert.ok(hold(repo, { ruleChecks: [confirmed] }), 'the confirmed entry does not cover a different edit of the same ident');
});

// ---- F11: stale inputs after confirm ----

test('F11 a rule reworded on the target after the confirm re-holds', (t) => {
  const { repo, wt } = makeRepo(t);
  flipWindPush(wt);
  const confirmed = entryFor(repo);
  commit(repo, { [RULE]: ruleText('A new sentence.\n') });
  git(wt, 'rebase', '-q', TARGET);
  assert.ok(hold(repo, { ruleChecks: [confirmed] }));
});

test('F11 a deleted rule file leaves no match: passes, entry ignored, no throw', (t) => {
  const { repo, wt } = makeRepo(t);
  flipWindPush(wt);
  const confirmed = entryFor(repo);
  commit(wt, { [RULE]: null });
  assert.equal(hold(repo, { ruleChecks: [confirmed] }), null);
});

test('F11 a rule file edited on the branch counts as updated, and reverting that edit re-holds', (t) => {
  const { repo, wt } = makeRepo(t);
  flipWindPush(wt);
  assert.ok(hold(repo));
  commit(wt, { [RULE]: ruleText().replace('is on (true today', 'is off (false today') });
  assert.equal(hold(repo), null, 'the worker updated the rule');
  commit(wt, { [RULE]: ruleText() });
  assert.ok(hold(repo));
});

test('F11 a rebase onto a moved target with identical matched lines keeps cover', (t) => {
  const { repo, wt } = makeRepo(t);
  flipWindPush(wt);
  const confirmed = entryFor(repo);
  commit(repo, { 'unrelated.txt': 'moved\n' }, 'target moves');
  git(wt, 'rebase', TARGET);
  assert.equal(hold(repo, { ruleChecks: [confirmed] }), null);
});

test('F11 a rebase that changes the rule blob re-holds; a squash that removes the ident passes', (t) => {
  const { repo, wt } = makeRepo(t);
  flipWindPush(wt);
  const confirmed = entryFor(repo);
  commit(repo, { [RULE]: ruleText('Target-side edit of the rule.\n') }, 'target edits the rule');
  git(wt, 'rebase', TARGET);
  assert.ok(hold(repo, { ruleChecks: [confirmed] }), 'blob changed under the confirmation');
  commit(wt, { [CS]: CS_TEXT });
  git(wt, 'reset', '--soft', TARGET);
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'squash');
  assert.equal(hold(repo), null, 'the ident no longer differs from the target');
});

test('F11 a cherry-pick of the branch commit onto another branch is evaluated from refs, no stored head', (t) => {
  const { repo, wt } = makeRepo(t);
  const tip = flipWindPush(wt);
  const confirmed = entryFor(repo);
  git(repo, 'branch', 'other-branch', TARGET);
  git(repo, 'worktree', 'add', '-q', path.join(wt, '..', 'other-wt'), 'other-branch');
  git(path.join(wt, '..', 'other-wt'), 'cherry-pick', tip);
  assert.equal(hold(repo, { ruleChecks: [confirmed], branchRef: 'refs/heads/other-branch' }), null);
});

// ---- F13: git budget ----

test('F13 a 5000-line diff against 200 rule files costs the same git calls as one rule file', (t) => {
  const baseFiles = {};
  for (let i = 0; i < 200; i++) baseFiles['.claude/rules/rule_' + i + '.md'] = 'See ' + String.fromCharCode(96) + 'Ident' + i + 'Knob' + String.fromCharCode(96) + ' here.\n';
  const { repo, wt } = makeRepo(t, { baseFiles });
  const body = [];
  for (let i = 0; i < 5000; i++) body.push('int Ident' + (i % 300) + 'Knob' + (i % 7) + ' = ' + i + ';');
  commit(wt, { 'Core/Big.cs': body.join('\n') + '\n' });
  const calls = [];
  const spy = (cwd, args, input) => { calls.push(args); return defaultGit(cwd, args, input); };
  mod().ruleHoldReason({ repo, targetRef: TARGET, branchRef: BRANCH_REF, ruleChecks: [], assignee: WORKER, git: spy, run: okRun });
  const few = makeRepo(t);
  commit(few.wt, { 'Core/Big.cs': 'int Spare = 1;\n' });
  const large = calls.splice(0).length;
  mod().ruleHoldReason({ repo: few.repo, targetRef: TARGET, branchRef: BRANCH_REF, ruleChecks: [], assignee: WORKER, git: spy, run: okRun });
  assert.ok(large > 0);
  assert.ok(large <= calls.length + 1, `${large} calls for 200 rules, ${calls.length} for one`);
});

// ---- F14: gate fail-open ----

test('F14 any failing git call, empty ref or oversized rules passes with a logged reason', (t) => {
  const { repo, wt } = makeRepo(t);
  flipWindPush(wt);
  const cases = {
    'git nonzero': { git: () => ({ status: 1, stdout: '', stderr: 'boom' }) },
    'git throws': { git: () => { throw new Error('spawn failed'); } },
    'empty branch ref': { branchRef: '' },
    'empty target ref': { targetRef: '' },
    'missing target ref': { targetRef: 'no/such-target' }
  };
  for (const [name, over] of Object.entries(cases)) {
    const logs = [];
    assert.equal(hold(repo, { ...over, log: (m) => logs.push(m) }), null, name);
    assert.equal(logs.length >= 1, true, name + ' logs its reason');
  }
  for (const n of ['a', 'b', 'c']) commit(wt, { ['.claude/rules/big_' + n + '.md']: 'x'.repeat(900 * 1024) + '\n' });
  const logs = [];
  assert.equal(hold(repo, { log: (m) => logs.push(m) }), null, 'rules over 2 MiB in total');
  assert.match(logs.join('\n'), /2 ?MiB|too large|over/i);
});

// ---- F16: check-wikilinks at the gate ----

// A stand-in for ~/.claude/bin/check-wikilinks: scans .claude/**/*.md under args[0], prints "<abs>:<n>: [[x]]" for each
// [[x]] whose name is not "ok", exit 1 when any (the real tool's output and exit code).
function fakeWikilinks(spy = { calls: [] }, overrides = {}) {
  return (cmd, args, opts = {}) => {
    spy.calls.push({ cmd, args, opts });
    if (overrides.result) return typeof overrides.result === 'function' ? overrides.result(args, opts) : overrides.result;
    const dir = args[args.length - 1];
    const out = [];
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.md')) fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => { for (const m of line.matchAll(/\[\[([^\]]+)\]\]/g)) if (m[1] !== 'ok') out.push(p + ':' + (i + 1) + ': [[' + m[1] + ']]'); });
      }
    };
    walk(path.join(dir, '.claude'));
    return { status: out.length ? 1 : 0, stdout: out.join('\n') + (out.length ? '\n' : ''), stderr: '' };
  };
}

const worktrees = (repo) => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));

test('F16 a dead link the branch adds holds with ruleHold-style reason and the output tail', (t) => {
  const { repo, wt } = makeRepo(t);
  commit(wt, { '.claude/rules/new.md': 'see [[dead_b]]\n' });
  const spy = { calls: [] };
  const r = hold(repo, { run: fakeWikilinks(spy) });
  assert.ok(r && r.wikilink, 'held on exit 1');
  assert.match(JSON.stringify(r.wikilink) + r.reason, /dead_b/);
  assert.equal(worktrees(repo).length, 2, 'every check worktree removed (repo + worker only)');
});

test('F16 branch A,B vs target A holds B only; a shifted-line pre-existing link is not held', (t) => {
  const { repo, wt } = makeRepo(t, { baseFiles: { '.claude/rules/links.md': 'see [[dead_a]]\n' } });
  commit(wt, { '.claude/rules/links.md': 'a new first line\nsee [[dead_a]]\nsee [[dead_b]]\n' });
  const r = hold(repo, { run: fakeWikilinks() });
  assert.ok(r, 'held');
  const text = JSON.stringify(r.wikilink) + r.reason;
  assert.match(text, /dead_b/);
  assert.doesNotMatch(text, /dead_a/);
});

test('F16 branch A vs target A,B (a link fixed) is not held', (t) => {
  const { repo, wt } = makeRepo(t, { baseFiles: { '.claude/rules/links.md': 'see [[dead_a]]\nsee [[dead_b]]\n' } });
  commit(wt, { '.claude/rules/links.md': 'see [[dead_a]]\n' });
  assert.equal(hold(repo, { run: fakeWikilinks() }), null);
});

test('F16 a .cs-only diff never spawns the checker', (t) => {
  const { repo, wt } = makeRepo(t);
  commit(wt, { 'Core/X.cs': 'class X { int V = 1; }\n' });
  const spy = { calls: [] };
  assert.equal(hold(repo, { run: fakeWikilinks(spy) }), null);
  assert.equal(spy.calls.length, 0);
});

test('F16 branch run timeout, spawn error and exit 2 pass; target-run failures fail open with both worktrees removed', (t) => {
  const { repo, wt } = makeRepo(t);
  commit(wt, { '.claude/rules/new.md': 'see [[dead_b]]\n' });
  const bad = [{ status: null, signal: 'SIGTERM', stdout: '', stderr: '' }, { status: null, error: { code: 'ENOENT' }, stdout: '', stderr: '' }, { status: 2, stdout: '', stderr: 'usage' }];
  for (const result of bad) assert.equal(hold(repo, { run: fakeWikilinks({ calls: [] }, { result }) }), null, JSON.stringify(result));
  const thrower = () => { throw new Error('spawn'); };
  assert.equal(hold(repo, { run: thrower }), null);
  let n = 0;
  const targetFails = (cmd, args, opts) => (++n === 1 ? fakeWikilinks()(cmd, args, opts) : { status: 2, stdout: '', stderr: 'x' });
  assert.equal(hold(repo, { run: targetFails }), null, 'target run exit 2: fail open');
  assert.equal(worktrees(repo).length, 2, 'no leftover worktrees after any outcome');
});

test('F16 the injected runner gets a 10 s timeout and the check runs only on a .claude diff', (t) => {
  const { repo, wt } = makeRepo(t);
  commit(wt, { 'docs.md': 'plain\n' });
  const spy = { calls: [] };
  hold(repo, { run: fakeWikilinks(spy) });
  assert.equal(spy.calls.length, 0, 'check-wikilinks reads .claude alone in a repo');
  commit(wt, { '.claude/rules/new.md': 'plain\n' });
  hold(repo, { run: fakeWikilinks(spy) });
  assert.equal(spy.calls.length >= 1, true, 'a .claude diff runs the checker');
  assert.equal(spy.calls[0].opts.timeoutMs, 10000);
});

// ---- F2 / F7 / F8 through handleHarnessFfMerge ----

const ff = (repo, c, tip, closing = false) => handleHarnessFfMerge(WORKER, doneMsg(tip), [c], { repos: { GT: '', HoHo: '', Camp: repo }, wikilinkRun: okRun }, undefined, closing);

test('F2 handleHarnessFfMerge skips with ruleHold, never APPROVAL_PENDING or reviewGate, naming rule:line', (t) => {
  const { repo, wt } = makeRepo(t);
  const tip = flipWindPush(wt);
  const r = ff(repo, card(), tip);
  assert.equal(r?.skipped, true, JSON.stringify(r));
  assert.deepEqual(r?.ruleHold?.entries.map((e) => [e.path, e.idents]), [[RULE, ['ScoreWindPush']]]);
  assert.equal(r.ruleHold.head, tip);
  assert.notEqual(r?.reason, APPROVAL_PENDING);
  assert.notEqual(r?.reviewGate, true);
  assert.match(r?.reason ?? '', /project_combat_ai_planscore_scoring\.md:12/);
  assert.equal(git(repo, 'rev-parse', TARGET), git(repo, 'rev-parse', 'HEAD'), 'target not moved');
});

test('F3 a covering entry on the card lets the ff-merge proceed (no ruleHold)', (t) => {
  const { repo, wt } = makeRepo(t);
  const tip = flipWindPush(wt);
  const r = ff(repo, card({ ruleChecks: [entryFor(repo)] }), tip);
  assert.equal(r?.ruleHold, undefined, JSON.stringify(r));
});

test('F8 a Lime-approved card with an unconfirmed match is still held by the rule check', (t) => {
  const { repo, wt } = makeRepo(t);
  const tip = flipWindPush(wt);
  const r = ff(repo, card({ approvalRequired: false, tokens: { net: 'higher', limeApproval: true } }), tip);
  assert.ok(r?.ruleHold, JSON.stringify(r));
});

test('F7 a closing done on an integrated branch closes; stale or unconfirmed matches never strand it', (t) => {
  const { repo, wt } = makeRepo(t);
  const tip = flipWindPush(wt);
  git(repo, 'merge', '-q', '--ff-only', BRANCH);
  const merged = card({ merges: [{ sha: tip, repo: 'camp-repo', target: TARGET }] });
  assert.equal(ff(repo, merged, tip, true)?.ruleHold, undefined, 'closing on a merged branch');
  assert.equal(ff(repo, merged, tip, false)?.ruleHold, undefined, 'non-closing alreadyMerged ff');
});

test('a confirmation still covers once a hand-off to review released the assignee', (t) => {
  const { repo, wt } = makeRepo(t);
  const tip = flipWindPush(wt);
  const released = { assignee: '', releasedBy: WORKER };
  assert.ok(ff(repo, card(released), tip)?.ruleHold, 'the released card is judged');
  assert.equal(ff(repo, card({ ...released, ruleChecks: [entryFor(repo)] }), tip)?.ruleHold, undefined);
  assert.ok(ff(repo, card({ ...released, releasedBy: 'someone-else', handedOff: { at: '2026-12-13T09:00:00.000Z', by: WORKER }, ruleChecks: [entryFor(repo, { assignee: 'other' })] }), tip)?.ruleHold, 'another worker\'s word does not');
});

test('F6 a closing done on an open branch with an unconfirmed match is held, and a confirmed one proceeds', (t) => {
  const { repo, wt } = makeRepo(t);
  const tip = flipWindPush(wt);
  assert.ok(ff(repo, card({}), tip, true)?.ruleHold);
  assert.equal(ff(repo, card({ ruleChecks: [entryFor(repo)] }), tip, true)?.ruleHold, undefined);
  assert.ok(hold(repo, { assignee: 'other', ruleChecks: [entryFor(repo)] }), 'a non-assignee-confirmed entry does not cover');
});

// ---- follow-up 5 (F16 paths, F17 concurrency, F19 partial confirm) ----

test('F19 confirming one of two matching rules leaves the other held, naming only it', (t) => {
  const { repo, wt } = makeRepo(t);
  const cs = CS_TEXT.replace('ScoreWindPush = true', 'ScoreWindPush = false').replace('UnrelatedKnob = 3', 'UnrelatedKnob = 4');
  commit(wt, { [OTHER_RULE]: null }, 'drop other rule');
  commit(wt, { [CS]: cs });
  const base = makeRepo(t, { baseFiles: { '.claude/rules/knob.md': 'Tune ' + String.fromCharCode(96) + 'UnrelatedKnob' + String.fromCharCode(96) + ' sparingly.\n' } });
  const tip = commit(base.wt, { [CS]: cs });
  const r1 = hold(base.repo);
  assert.ok(r1 && r1.matches.some((m) => m.path === RULE) && r1.matches.some((m) => m.path === '.claude/rules/knob.md'));
  const r2 = hold(base.repo, { ruleChecks: [entryFor(base.repo)] });
  assert.ok(r2, 'still held on the unconfirmed rule');
  assert.ok(r2.matches.every((m) => m.path === '.claude/rules/knob.md'), JSON.stringify(r2.matches));
  assert.ok(tip);
});

test('F16 an integrated branch with a dead link in its diff is not stranded (closing and non-closing)', (t) => {
  const { repo, wt } = makeRepo(t);
  const tip = commit(wt, { '.claude/rules/new.md': 'see [[dead_b]]\n' });
  git(repo, 'merge', '-q', '--ff-only', BRANCH);
  const merged = card({ merges: [{ sha: tip, repo: 'camp-repo', target: TARGET }] });
  const deps = { repos: { GT: '', HoHo: '', Camp: repo }, wikilinkRun: fakeWikilinks() };
  for (const closing of [true, false]) {
    const r = handleHarnessFfMerge(WORKER, doneMsg(tip), [merged], deps, undefined, closing);
    assert.equal(r?.ruleHold, undefined, 'closing=' + closing);
  }
});

test('F16 an open branch with a dead link is held through handleHarnessFfMerge (same ruleHold flag) and the worker clears it by fixing the link', (t) => {
  const { repo, wt } = makeRepo(t);
  const tip = commit(wt, { '.claude/rules/new.md': 'see [[dead_b]]\n' });
  const deps = { repos: { GT: '', HoHo: '', Camp: repo }, wikilinkRun: fakeWikilinks() };
  const held = handleHarnessFfMerge(WORKER, doneMsg(tip), [card()], deps);
  assert.equal(held?.ruleHold?.wikilink, true, JSON.stringify(held));
  assert.match(held?.reason ?? '', /dead_b/);
  const fixed = commit(wt, { '.claude/rules/new.md': 'see [[ok]]\n' });
  const after = handleHarnessFfMerge(WORKER, doneMsg(fixed), [card()], deps);
  assert.equal(after?.ruleHold, undefined, 'fixing the link clears the hold');
});

test('a dropped or already-closed card is skipped, never held by the rule gate', (t) => {
  const { repo, wt } = makeRepo(t);
  const tip = flipWindPush(wt);
  for (const over of [{ merge: false }, { status: 'done' }]) {
    for (const closing of [true, false]) {
      const r = ff(repo, card(over), tip, closing);
      assert.equal(r?.ruleHold, undefined, JSON.stringify(over) + closing);
    }
  }
});

// The hiveAutoMerge mail and the resendDone re-send are tested by calling them: test/rule-check-consumers.test.cjs.

// ---- noise: any mention held 146 of GravityTactics' last 200 commits; a declared name on a removed line, 14 of 400 ----

test('a new use of a named identifier passes', (t) => {
  const { repo, wt } = makeRepo(t);
  commit(wt, { 'Core/Other.cs': 'class Other { bool B() => PlayerAIStrategy.ScoreWindPush; }\n' });
  assert.equal(hold(repo), null);
});

test('a removed use of a named identifier passes', (t) => {
  const { repo, wt } = makeRepo(t, { baseFiles: { 'Core/Use.cs': 'if (ScoreWindPush) Go();\n' } });
  commit(wt, { 'Core/Use.cs': 'Go();\n' });
  assert.equal(hold(repo), null);
});

test('a declaration moved to another file unchanged passes', (t) => {
  const { repo, wt } = makeRepo(t);
  const line = '    public const bool ScoreWindPush = true;\n';
  commit(wt, { [CS]: CS_TEXT.replace(line, ''), 'Core/AI/Moved.cs': 'class Moved {\n' + line + '}\n' });
  assert.equal(hold(repo), null);
});

test('backticked short and common words never hold', (t) => {
  const { repo, wt } = makeRepo(t, { baseFiles: { '.claude/rules/words.md': 'The `state` and `Hp` fields.\n', 'Core/W.cs': 'int state = 1;\nint Hp = 2;\n' } });
  commit(wt, { 'Core/W.cs': 'int state = 5;\nint Hp = 6;\n' });
  assert.equal(hold(repo), null);
});

test('a merge at an expected head is not judged again: that head passed in the same attempt\'s dry run', (t) => {
  const { repo, wt } = makeRepo(t);
  const tip = flipWindPush(wt);
  const deps = { repos: { GT: '', HoHo: '', Camp: repo }, wikilinkRun: okRun };
  const r = handleHarnessFfMerge(WORKER, doneMsg(tip), [card()], deps, undefined, false, undefined, false, tip);
  assert.equal(r?.ruleHold, undefined, JSON.stringify(r));
});
