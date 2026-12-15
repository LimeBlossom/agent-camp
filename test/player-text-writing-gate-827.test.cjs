'use strict';
// Card 827: a diff that adds player-facing text needs the game-writing skill loaded before the adding commit
// and an Inspired-by line; control prompts, menu labels and one-line rules are exempt; wording the card did
// not ask for is asked of Lime, not merged. API under test (to be written at the implement step):
//   writingSkillUse.ts: skillLoadTimes(transcriptText) -> ms[]; loadState(commitMs, times|undefined) -> true|false|'unknown'
//   playerTextInspiration.ts: isExemptPlayerString(s); reviewPlayerText({repo, card, messages, commits:[{sha, diff, load}], approved?, cut?})
//     -> {findings: string[], ask: string[]}
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { skillLoadTimes, loadState, planWritingHold, applyLoadAccept } = loadTs('src/main/writingSkillUse.ts');
const { reviewPlayerText, isExemptPlayerString } = loadTs('src/main/playerTextInspiration.ts');

const CSD = '/repos/ChillSeekersDemake';
const rs = (line) => `diff --git a/src/screens.rs b/src/screens.rs\n--- a/src/screens.rs\n+++ b/src/screens.rs\n@@ -1 +1 @@\n+${line}\n`;
const sub = (s) => rs(`    draw_text("${s}", x, y, 24.0, WHITE);`);
const MENU_CARD = '# snip-1: menu visuals\nMake the title screen look good.';
const WRITE_CARD = '# c2: Title subtitle\nAdd a subtitle under the title.';
const CITE = 'Inspired by: Celeste, the chapter subtitle under the title';
const run = (o) => reviewPlayerText({ repo: CSD, card: MENU_CARD, messages: '', commits: [], ...o });
const commit = (s, load, sha = 'aaaaaaa') => ({ sha, diff: sub(s), load });

// --- (a)(b)(c) from the card ---
test('(a) CSD flavor text on a card that did not ask for it, no skill load, no citation: sent back', () => {
  const r = run({ commits: [commit('A thawing puzzle', false)] });
  assert.ok(r.findings.some((f) => /game-writing/.test(f) && /A thawing puzzle/.test(f)));
  assert.ok(r.findings.some((f) => /Inspired by/.test(f)));
  assert.ok(r.findings.some((f) => /not asked for|did not ask/i.test(f)));
  assert.deepEqual(r.ask, []);
});

test('(b) requested subtitle, skill loaded before the commit, Inspired-by present: passes', () => {
  const r = run({ card: WRITE_CARD, messages: CITE, commits: [commit('Frost on the glass', true)] });
  assert.deepEqual(r, { findings: [], ask: [] });
});

test('(c) a control prompt only passes with no skill and no citation', () => {
  assert.deepEqual(run({ commits: [commit('Press A to play', false)] }), { findings: [], ask: [] });
});

test('CSD detection: only .rs text-call lines count, comments and non-text lines do not', () => {
  assert.deepEqual(run({ commits: [{ sha: 'b', load: false, diff: rs('    let key = "some_key_name";') }] }), { findings: [], ask: [] });
  assert.deepEqual(run({ commits: [{ sha: 'b', load: false, diff: rs('    // draw_text("A thawing puzzle")') }] }), { findings: [], ask: [] });
});

// --- exemptions ---
const ex = (x) => isExemptPlayerString(x);
test('control prompt Press A passes with no skill', () => { assert.equal(ex('Press A to play'), true); assert.equal(ex('Hold Space to jump'), true); });
test('menu label Main Menu passes with no skill', () => assert.equal(ex('Main Menu'), true));
test('one-line rule Push the crate passes with no skill', () => assert.equal(ex('Push the crate onto the pad'), true));
test('The Frozen Gate is flagged as flavor', () => assert.equal(ex('The Frozen Gate'), false));
test('13-word Push sentence is flagged', () => assert.equal(ex('Push the crate onto the pad and then slide it past the three frozen gates'), false));
test('Ready to go! is flagged', () => assert.equal(ex('Ready to go!'), false));
test('Snow over the ridge is flagged', () => assert.equal(ex('Snow over the ridge'), false));
test('two-sentence Push rule is flagged', () => assert.equal(ex('Push the crate. Then rest.'), false));

// --- load ordering ---
const jl = (iso, skill) => JSON.stringify({ type: 'assistant', timestamp: iso, message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill } }] } });
test('skillLoadTimes reads game-writing Skill calls, plugin form too, and ignores other skills', () => {
  const t = [jl('2026-12-14T12:05:00.000Z', 'game-writing'), jl('2026-12-14T12:06:00.000Z', 'plugin:game-writing'), jl('2026-12-14T12:07:00.000Z', 'game-ui')].join('\n');
  assert.deepEqual(skillLoadTimes(t), [Date.parse('2026-12-14T12:05:00.000Z'), Date.parse('2026-12-14T12:06:00.000Z')]);
});
test('loadState: load strictly before the commit counts; no transcript is unknown', () => {
  const at = Date.parse('2026-12-14T12:00:00Z');
  assert.equal(loadState(at, [at - 5000]), true);
  assert.equal(loadState(at, [at + 5 * 60000]), false);
  assert.equal(loadState(at, []), false);
  assert.equal(loadState(at, undefined), 'unknown');
});
test('same session, load after the commit: sent back naming game-writing', () => {
  const r = run({ card: WRITE_CARD, messages: CITE, commits: [commit('Frost on the glass', loadState(Date.parse('2026-12-14T12:00:00Z'), [Date.parse('2026-12-14T12:05:00Z')]))] });
  assert.ok(r.findings.some((f) => /game-writing/.test(f) && /Frost on the glass/.test(f)));
});
test('a stale load in an earlier session does not cover a later commit; an earlier string stays covered', () => {
  const r = run({ card: WRITE_CARD, messages: CITE, commits: [commit('Frost on the glass', true, 'a1'), commit('Thaw the slow wind', false, 'b2')] });
  assert.equal(r.findings.length, 1);
  assert.match(r.findings[0], /Thaw the slow wind/);
  const ok = run({ card: WRITE_CARD, messages: CITE, commits: [commit('Frost on the glass', true, 'a1'), { sha: 'b2', load: false, diff: rs('    let n = 3;') }] });
  assert.deepEqual(ok, { findings: [], ask: [] });
});

// --- missing item named ---
test('requested wording naming each missing item: skill only, citation only', () => {
  const noSkill = run({ card: WRITE_CARD, messages: CITE, commits: [commit('Frost on the glass', false)] });
  assert.ok(noSkill.findings.some((f) => /game-writing/.test(f)) && !noSkill.findings.some((f) => /Inspired by/.test(f)));
  const noCite = run({ card: WRITE_CARD, commits: [commit('Frost on the glass', true)] });
  assert.ok(noCite.findings.some((f) => /Inspired by/.test(f)) && !noCite.findings.some((f) => /game-writing/.test(f)));
});
test('a card quoting the wording verbatim (Lime dictated it) passes with no skill', () => {
  assert.deepEqual(run({ card: 'Lime: subtitle is "Frost on the glass"', commits: [commit('Frost on the glass', false)] }), { findings: [], ask: [] });
});

// --- unrequested wording: ask Lime ---
test('unrequested string with load and citation: an ask quoting it, no finding, no merge', () => {
  const r = run({ messages: CITE, commits: [commit('A thawing puzzle', true)] });
  assert.deepEqual(r, { findings: [], ask: ['A thawing puzzle'] });
});
test('subtitle requested plus an unrelated flavor line: the ask quotes only the unrelated line', () => {
  const unrelated = { sha: 'c3', load: true, diff: `diff --git a/src/levels.rs b/src/levels.rs\n--- a/src/levels.rs\n+++ b/src/levels.rs\n@@ -1 +1 @@\n+    caption("Snow keeps old secrets");\n` };
  const r = run({ card: WRITE_CARD, messages: CITE, commits: [commit('Frost on the glass', true, 'a1'), unrelated] });
  assert.deepEqual(r, { findings: [], ask: ['Snow keeps old secrets'] });
});
test('ask plus a blocking finding: the finding wins and no ask is posted', () => {
  const r = run({ commits: [commit('A thawing puzzle', true)] });
  assert.ok(r.findings.length && r.ask.length === 0);
});
test('approved strings pass; an edited string is asked again', () => {
  assert.deepEqual(run({ messages: CITE, approved: ['A thawing puzzle'], commits: [commit('A thawing puzzle', true)] }), { findings: [], ask: [] });
  assert.deepEqual(run({ messages: CITE, approved: ['A thawing puzzle'], commits: [commit('A thawing puzzle, slowly', true)] }).ask, ['A thawing puzzle, slowly']);
});
test('a cut string still in the diff is a blocking finding even with load and citation', () => {
  const r = run({ messages: CITE, cut: ['A thawing puzzle'], commits: [commit('A thawing puzzle', true)] });
  assert.ok(r.findings.some((f) => /cut/i.test(f) && /A thawing puzzle/.test(f)));
});
test('unknown load is neither pass nor send-back: reported as unknown for the Boss hold', () => {
  const r = run({ card: WRITE_CARD, messages: CITE, commits: [commit('Frost on the glass', 'unknown', 'd4e5f6a')] });
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.unknownLoads, ['d4e5f6a']);
});
test('missing citation plus unknown load: send back for the citation, no unknown hold yet', () => {
  const r = run({ card: WRITE_CARD, commits: [commit('Frost on the glass', 'unknown', 'd4e5f6a')] });
  assert.ok(r.findings.some((f) => /Inspired by/.test(f)));
  assert.equal(r.unknownLoads, undefined);
});

test('load at the commit second: sent back', () => {
  const at = Date.parse('2026-12-14T12:00:00Z');
  const r = run({ card: WRITE_CARD, messages: CITE, commits: [commit('Frost on the glass', loadState(at, [at]))] });
  assert.ok(r.findings.some((f) => /game-writing/.test(f)));
});

// --- S9: unknown load holds for the Boss (pure planner; persistence and the task-patch field in the wiring) ---
const K = ['sid1:d4e5f6a'];
test('unknown load: holdForBoss called once, hold set, no rework', () => {
  const r = planWritingHold({ unknownKeys: K, accepted: [], hold: undefined });
  assert.deepEqual(r, { action: 'hold', keys: K });
});
test('two reviews of an unknown load give one holdForBoss call', () => {
  const r = planWritingHold({ unknownKeys: K, accepted: [], hold: { keys: K } });
  assert.equal(r.action, 'none');
});
test('Boss accept, then merge, with no second hold', () => {
  const acc = applyLoadAccept({ hold: { keys: K }, accepted: [] }, 'boss');
  assert.equal(acc.ok, true);
  assert.deepEqual(acc.accepted, K);
  assert.equal(acc.hold, undefined);
  assert.equal(planWritingHold({ unknownKeys: K, accepted: acc.accepted, hold: acc.hold }).action, 'none');
});
test('after an accept, the new hold lists only the new commit', () => {
  const r = planWritingHold({ unknownKeys: [...K, 'sid1:ffff000'], accepted: K, hold: undefined });
  assert.deepEqual(r, { action: 'hold', keys: ['sid1:ffff000'] });
});
test('missing citation plus unknown load: rework, no holdForBoss', () => {
  const r = run({ card: WRITE_CARD, commits: [commit('Frost on the glass', 'unknown', 'd4e5f6a')] });
  assert.ok(r.findings.length && r.unknownLoads === undefined);
});
test('unknown load plus unrequested wording: hold first, ask after the accept', () => {
  const r = run({ messages: CITE, commits: [commit('A thawing puzzle', 'unknown', 'd4e5f6a')] });
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.unknownLoads, ['d4e5f6a']);
  assert.deepEqual(r.ask, []);
  const after = run({ messages: CITE, commits: [commit('A thawing puzzle', true, 'd4e5f6a')] });
  assert.deepEqual(after.ask, ['A thawing puzzle']);
});
test('worker writingLoadAccept task-patch refused', () => {
  const r = applyLoadAccept({ hold: { keys: K }, accepted: [] }, 'worker');
  assert.equal(r.ok, false);
  assert.deepEqual(r.accepted, []);
});
