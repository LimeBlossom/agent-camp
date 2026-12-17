'use strict';

/**
 * Regression for the repeated empty-inbox wake.
 *
 * The inbox nudge is QUEUED the moment fresh mail is seen and TYPED only once the
 * agent is idle and off cooldown, and it persists across a renderer reload. Mail
 * arriving while an agent is mid-turn therefore queues one nudge per 4s poll,
 * the agent drains its whole inbox on the first one, and every nudge behind it
 * lands on a directory the agent has already emptied — a delivery slot and a
 * model round-trip each, to be told there is nothing new. Three agents reported
 * it; one checked immediately and again at +2s and never found a file.
 *
 * The queue already holds exactly this invariant for `/compact`, for exactly this
 * reason ("idempotent in the worst way"). The nudge is the second command with
 * that property. These tests pin the predicate the invariant depends on, in the
 * spirit of the isCompactionCommand tests in provider-automation.test.cjs.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { inboxNudgeText, isInboxNudge } = loadTs('src/shared/hiveNudge.ts');

// — the queue's one-pending-nudge invariant depends entirely on this predicate —

test('every nudge the app builds is recognised as one, whatever ids it carries', () => {
  for (const ids of [[], ['a'], ['2026-08-19T18-01-00-000Z-ryan-notify-race', 'b-2']]) {
    assert.equal(isInboxNudge(inboxNudgeText(ids)), true, JSON.stringify(ids));
  }
});

test('two nudges with different ids both match, so the duplicate is dropped', () => {
  // The real queued shape: a second poll names different mail. Matching the whole
  // string instead of the fixed head would never dedupe, which is the bug.
  const first = inboxNudgeText(['msg-1']);
  const second = inboxNudgeText(['msg-2', 'msg-3']);
  assert.notEqual(first, second);
  assert.equal([first].some((t) => isInboxNudge(t)) && isInboxNudge(second), true);
});

test('prose that merely mentions the inbox is NOT a nudge', () => {
  // The queue carries operator instructions too; dropping one as a duplicate
  // nudge would silently lose real work.
  assert.equal(isInboxNudge('Please check whether you have new hive inbox message(s)'), false);
  assert.equal(isInboxNudge('summarise your inbox'), false);
  assert.equal(isInboxNudge(''), false);
});

// — the payload —

test('the nudge names the messages that prompted it', () => {
  const text = inboxNudgeText(['2026-08-19T17-10-00-000Z-broadcast-retro-rule']);
  assert.match(text, /2026-08-19T17-10-00-000Z-broadcast-retro-rule/);
});

test('the nudge keeps the pending inbox authoritative, not the id list', () => {
  // A nudge suppressed by the one-pending rule leaves its ids unnamed, so an
  // agent that stopped at the list would miss that mail entirely.
  const text = inboxNudgeText(['msg-1']);
  assert.match(text, /Work what is pending/);
});

test('a nudge with no ids is still a well-formed nudge', () => {
  const text = inboxNudgeText([]);
  assert.equal(isInboxNudge(text), true);
  assert.doesNotMatch(text, /at least:/);
});

test('the boss nudge never says to message god, the worker nudge never names god, and isInboxNudge matches the boss nudge', () => {
  const boss = inboxNudgeText(['msg-1'], 'boss');
  assert.doesNotMatch(boss, /message (the Boss|god)/i);
  assert.doesNotMatch(inboxNudgeText(['msg-1']), /god/);
  assert.equal(isInboxNudge(boss), true, 'still recognised by the one-pending rule');
});

test('the Boss compact resume is a work-start prompt: delivered normally, dropped at closing time', () => {
  const { bossCompactResumeText, isWorkStartPrompt, nudgeForWakeMode } = loadTs('src/shared/hiveNudge.ts');
  const text = bossCompactResumeText('/hive/agents/god', '');
  assert.match(text, /\/hive\/agents\/god\/boss-tasks\.md/);
  assert.doesNotMatch(text, /every worker/, 'the Decider no longer sweeps the floor after a compaction');
  assert.match(text, /Pichu, the Dispatcher/);
  assert.equal(isWorkStartPrompt(text), true);
  assert.equal(isInboxNudge(text), false);
  assert.equal(nudgeForWakeMode(text, 'normal', [], 'boss'), text);
  assert.equal(nudgeForWakeMode(text, 'closing', [], 'boss'), null);
});

test('the Boss compaction focus keeps the rule message and adds the delegations', () => {
  const { bossCompactionFocus, BOSS_COMPACTION_FOCUS } = loadTs('src/shared/triggers.ts');
  assert.equal(bossCompactionFocus('Keep X.'), `Keep X. ${BOSS_COMPACTION_FOCUS}`);
  assert.equal(bossCompactionFocus('  '), BOSS_COMPACTION_FOCUS);
  assert.doesNotMatch(BOSS_COMPACTION_FOCUS, /\n/);
});

test('the normal nudges stay short and carry no standing rules', () => {
  const BUDGET = 120;
  for (const who of ['worker', 'boss']) {
    const text = inboxNudgeText([], who);
    assert.ok(text.length <= BUDGET, who + ' nudge is ' + text.length + ' chars');
    assert.doesNotMatch(text, /hive-ack <id>|--action|authoritative|autonomously/);
  }
});

test('the moved rules are in the generated prompt and protocol files, and the Boss is never told to message the Boss', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { HiveManager, protocolBossMarkdown } = loadTs('src/main/hive.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-nudge-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hive = new HiveManager(() => dir);
  hive.ensureHive();
  const root = hive.root();
  const prompt = (meta) => hive.injectedPrompt(meta, path.join(root, 'agents', meta.id), root, false, false, undefined, '');
  const worker = prompt({ id: 'w-1', name: 'W', isGod: false });
  const boss = prompt({ id: 'god', name: 'Boss', isGod: true });
  const protocol = fs.readFileSync(path.join(root, 'PROTOCOL.md'), 'utf8');
  for (const doc of [worker, boss, protocol]) {
    assert.match(doc, /inbox directory is authoritative/);
    assert.match(doc, /already in inbox\/\.done\/ was handled/);
    assert.match(doc, /Act autonomously/);
    assert.match(doc, /hive-ack <id> --action/);
  }
  assert.match(worker, /message the Boss \("to":"boss"\)/);
  assert.match(protocol, /message `boss`/);
  assert.doesNotMatch(boss, /message the Boss/);
  assert.match(boss, /ASK ME/);
  assert.match(protocolBossMarkdown(), /Act autonomously, and only ask the human \(the ASK ME board\)/);
});
