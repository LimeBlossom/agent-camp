'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite') ?? {};
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { AgyRefusalTerminal } = loadTs('src/main/agyRefusalTerminal.ts');

const originalLoad = Module._load;
let quotaWatch;
try {
  Module._load = function (request, ...args) {
    if (request !== 'better-sqlite3') return originalLoad.call(this, request, ...args);
    return class {
      constructor(file, options) {
        return new DatabaseSync(file, { readOnly: true });
      }
    };
  };
  quotaWatch = loadTs('src/main/quotaWatch.ts');
} finally {
  Module._load = originalLoad;
}

const { AgyTrustWatch, noProgressReason, startupHasUsage, agyTrustStartup } = quotaWatch;

const CWD = '/work/agents/agent-a/project';
const OTHER = '/work/agents/agent-b/project';
const TRUST_PROMPT = [
  'Do you trust the contents of this folder?',
  '',
  `  ${CWD}`,
  '',
  '  1. Yes, trust this folder',
  '  2. Yes, trust this folder for this session',
  '  3. No, exit',
].join('\n');
const QUOTED = [
  'grep -rn "Do you trust the contents" src/main/',
  "src/x.ts:43:  if (/Do you trust the contents/i.test(text)) return 'trust';",
  'The prompt says "Do you trust the contents of this folder?" and offers 1. Yes, trust this folder',
].join('\n');
const READY = ['Antigravity CLI 1.0', '', '>', '', '? for shortcuts'].join('\n');

test('detects an actual startup trust prompt with launch cwd and deduplicates repeats', () => {
  const watch = new AgyTrustWatch();
  assert.equal(watch.observe('a', TRUST_PROMPT, CWD, 100), true);
  assert.equal(watch.observe('a', TRUST_PROMPT, CWD, 100), false);
  assert.deepEqual(watch.get('a', 100), { cwd: CWD });
  const reason = noProgressReason('antigravity', false, { agyTrustCwd: watch.get('a', 100)?.cwd });
  assert.match(reason, /folder-trust/i);
  assert.ok(reason.includes(CWD));
});

test('rejects ordinary or quoted output containing the trust phrase before startup succeeds', () => {
  const watch = new AgyTrustWatch();
  assert.equal(watch.observe('a', QUOTED, CWD, 100), false);
  assert.equal(watch.get('a', 100), undefined);
  assert.equal(noProgressReason('antigravity', false, { agyTrustCwd: watch.get('a', 100)?.cwd }), 'no model activity');
});

test('a ready screen ends the launch watch; later trust text is ignored', () => {
  const watch = new AgyTrustWatch();
  assert.equal(watch.observe('a', TRUST_PROMPT, CWD, 100), true);
  assert.equal(watch.observe('a', READY, CWD, 100), false);
  assert.equal(watch.get('a', 100), undefined);
  assert.equal(watch.observe('a', TRUST_PROMPT, CWD, 100), false);
});

test('resolve clears the cause and keeps the launch past startup', () => {
  const watch = new AgyTrustWatch();
  assert.equal(watch.observe('a', TRUST_PROMPT, CWD, 100), true);
  watch.resolve('a', 100);
  assert.equal(watch.get('a', 100), undefined);
  assert.equal(watch.observe('a', TRUST_PROMPT, CWD, 100), false);
  assert.equal(noProgressReason('antigravity', true, { agyTrustCwd: CWD }), 'no model activity');
});

test('a prior session being ready cannot suppress a current trust stall', () => {
  const watch = new AgyTrustWatch();
  watch.resolve('a', 100);
  assert.equal(watch.observe('a', TRUST_PROMPT, OTHER, 200), true);
  assert.deepEqual(watch.get('a', 200), { cwd: OTHER });
  assert.equal(watch.get('a', 100), undefined);
});

test('clear forgets the agent entirely', () => {
  const watch = new AgyTrustWatch();
  watch.observe('a', TRUST_PROMPT, CWD, 100);
  watch.clear('a');
  assert.equal(watch.get('a', 100), undefined);
});

test('heartbeat: stale previous-launch usage does not hide a current trust prompt', () => {
  const watch = new AgyTrustWatch();
  const session = { atMs: 200 };
  assert.equal(watch.observe('a', TRUST_PROMPT, CWD, 200), true);
  const hasUsage = startupHasUsage('antigravity', { ts: 150 }, session);
  assert.equal(hasUsage, false);
  const startup = agyTrustStartup(watch, 'a', hasUsage, session);
  assert.deepEqual(startup, { agyTrustCwd: CWD });
  assert.match(noProgressReason('antigravity', hasUsage, startup), /folder-trust prompt for/);
});

test('heartbeat: current-launch usage clears the stall and later prompts stay quiet', () => {
  const watch = new AgyTrustWatch();
  const session = { atMs: 200 };
  watch.observe('a', TRUST_PROMPT, CWD, 200);
  const hasUsage = startupHasUsage('antigravity', { ts: 250 }, session);
  assert.equal(hasUsage, true);
  assert.equal(agyTrustStartup(watch, 'a', hasUsage, session), undefined);
  assert.equal(watch.observe('a', TRUST_PROMPT, CWD, 200), false);
});

test('heartbeat: a stall recorded for an older launch is not reported for the current one', () => {
  const watch = new AgyTrustWatch();
  watch.observe('a', TRUST_PROMPT, CWD, 100);
  assert.equal(agyTrustStartup(watch, 'a', false, { atMs: 200 }), undefined);
});

test('startupHasUsage keeps other provider semantics', () => {
  assert.equal(startupHasUsage('claude', { ts: 1 }, { atMs: 200 }), true);
  assert.equal(startupHasUsage('codex', { ts: 1 }, { atMs: 200 }), false);
  assert.equal(startupHasUsage('codex', { ts: 300 }, { atMs: 200 }), true);
  assert.equal(startupHasUsage('codex', { ts: 1 }, undefined), true);
  assert.equal(startupHasUsage('antigravity', undefined, { atMs: 200 }), false);
});

const ESC = '\x1b';
const STYLED = [
  `${ESC}[2J${ESC}[H${ESC}[1;36mDo you trust the contents of this folder?${ESC}[0m`,
  '',
  `  ${ESC}[2m${CWD}${ESC}[0m`,
  '',
  `${ESC}[32m> 1. Yes, trust this folder${ESC}[0m`,
  `  2. Yes, trust this folder for this session`,
  `  3. No, exit`,
].join('\r\n');
const READY_STYLED = `${ESC}[2J${ESC}[H${ESC}[1mAntigravity CLI 1.0${ESC}[0m\r\n\r\n${ESC}[36m>${ESC}[0m\r\n\r\n? for shortcuts`;

function screenOf(term, data) {
  return new Promise((resolve) => term.write(data, () => {}, resolve));
}

test('styled raw ANSI trust prompt is detected from the rendered screen, split across chunks', async () => {
  const term = new AgyRefusalTerminal();
  const watch = new AgyTrustWatch();
  let screen = '';
  for (let i = 0; i < STYLED.length; i += 7) screen = await screenOf(term, STYLED.slice(i, i + 7));
  assert.equal(watch.observe('a', screen, CWD, 100), true);
  assert.equal(watch.observe('a', screen, CWD, 100), false);
  assert.deepEqual(watch.get('a', 100), { cwd: CWD });
  term.dispose();
});

test('after the prompt is repainted away, scrollback holds no stale trust and the stall clears', async () => {
  const term = new AgyRefusalTerminal();
  const watch = new AgyTrustWatch();
  assert.equal(watch.observe('a', await screenOf(term, STYLED), CWD, 100), true);
  const gone = await screenOf(term, `${ESC}[2J${ESC}[H${ESC}[1mStarting session...${ESC}[0m`);
  assert.doesNotMatch(gone, /trust/i);
  assert.equal(watch.observe('a', gone, CWD, 100), false);
  assert.equal(watch.get('a', 100), undefined);
  assert.equal(watch.observe('a', await screenOf(term, READY_STYLED), CWD, 100), false);
  assert.equal(watch.observe('a', await screenOf(term, STYLED), CWD, 100), false);
  term.dispose();
});

test('styled quoted trust text in ordinary output is not a prompt', async () => {
  const term = new AgyRefusalTerminal();
  const watch = new AgyTrustWatch();
  const screen = await screenOf(term, `${ESC}[33m${QUOTED.split('\n').join('\r\n')}${ESC}[0m`);
  assert.equal(watch.observe('a', screen, CWD, 100), false);
  term.dispose();
});

test('transient repaint clears the visible stall; same prompt re-arms without a second log; new launch logs again', async () => {
  const term = new AgyRefusalTerminal();
  const watch = new AgyTrustWatch();
  assert.equal(watch.observe('a', await screenOf(term, STYLED), CWD, 100), true);
  const transient = await screenOf(term, `${ESC}[2J${ESC}[HStarting session...`);
  assert.equal(watch.observe('a', transient, CWD, 100), false);
  assert.equal(watch.get('a', 100), undefined);
  assert.equal(agyTrustStartup(watch, 'a', false, { atMs: 100 }), undefined);
  assert.equal(watch.observe('a', await screenOf(term, STYLED), CWD, 100), false);
  assert.deepEqual(watch.get('a', 100), { cwd: CWD });
  assert.equal(watch.observe('a', await screenOf(term, STYLED), CWD, 200), true);
  term.dispose();
});

test('narrow PTY geometry wraps the question and options; rendered logical lines still match, scrollback excluded', async () => {
  const term = new AgyRefusalTerminal();
  term.resize(20, 30);
  const watch = new AgyTrustWatch();
  const stale = Array.from({ length: 30 }, () => 'Do you trust the contents of this folder?\r\n1. Yes, trust this folder').join('\r\n');
  let screen = await screenOf(term, `${ESC}[1mfiller${ESC}[0m\r\n${ESC}[2J${ESC}[H`);
  assert.equal(watch.observe('a', screen, CWD, 100), false);
  screen = await screenOf(term, STYLED);
  assert.match(screen, /^Do you trust the contents of this folder\?$/m);
  assert.equal(watch.observe('a', screen, CWD, 100), true);
  // scrolled-off prompt text must not count: push it into scrollback, then show other output
  const t2 = new AgyRefusalTerminal();
  t2.resize(20, 30);
  const w2 = new AgyTrustWatch();
  await screenOf(t2, STYLED);
  const after = await screenOf(t2, '\r\n'.repeat(40) + 'working...');
  assert.doesNotMatch(after, /trust/i);
  assert.equal(w2.observe('a', after, CWD, 100), false);
  void stale;
  term.dispose(); t2.dispose();
});

const fs = require('node:fs');
const path = require('node:path');
const agyQuotaParse = loadTs('src/main/agyQuotaParse.ts');

const LIVE_FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'agy-trust.screen.txt'), 'utf8');
const SNIP_CWD = '/srv/scratch/.hive-scratch/tepig-mxeuvkm8';
const SNIP_PROMPT = [
  'Accessing workspace:',
  '',
  SNIP_CWD,
  '',
  'Do you trust the contents of this project?',
  '',
  'Antigravity CLI requires permission to read, edit, and execute files here.',
  '',
  '> Yes, I trust this folder',
  '  No, exit',
  '',
  '  ↑/↓ Navigate · enter Confirm',
  'Gemini 4 Neon (Medium) | ctx 2% ... | gemini-5h 76% (4h4m) · 3p-wk 0% (4h35m) · gemini-wk 21% (4d6h)',
].join('\n');
const SNIP_STYLED = [
  `${ESC}[2J${ESC}[H${ESC}[33mAccessing workspace:${ESC}[0m`,
  '',
  `${ESC}[1m${SNIP_CWD}${ESC}[0m`,
  '',
  'Do you trust the contents of this project?',
  '',
  `${ESC}[34mAntigravity CLI${ESC}[0m requires permission to read, edit, and execute files here.`,
  '',
  `${ESC}[36m> Yes, I trust this folder${ESC}[0m`,
  '  No, exit',
  '',
  '  ↑/↓ Navigate · enter Confirm',
].join('\r\n');
const LIVE_QUOTED = [
  'grep -rn "Do you trust the contents of this project?" src/main/',
  'The prompt says "Do you trust the contents of this project?" and "> Yes, I trust this folder"',
].join('\n');

test('shared detector isAgyTrustPrompt matches live fixture and snip wording, rejects quoted lines', () => {
  assert.equal(typeof agyQuotaParse.isAgyTrustPrompt, 'function', 'isAgyTrustPrompt must be exported from src/main/agyQuotaParse.ts');
  assert.equal(agyQuotaParse.isAgyTrustPrompt(LIVE_FIXTURE), true);
  assert.equal(agyQuotaParse.isAgyTrustPrompt(SNIP_PROMPT), true);
  assert.equal(agyQuotaParse.isAgyTrustPrompt(TRUST_PROMPT), true);
  assert.equal(agyQuotaParse.isAgyTrustPrompt(LIVE_QUOTED), false);
  assert.equal(agyQuotaParse.isAgyTrustPrompt(QUOTED), false);

  const qwSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'quotaWatch.ts'), 'utf8');
  assert.match(qwSrc, /isAgyTrustPrompt/, 'AgyTrustWatch must share isAgyTrustPrompt rather than duplicating prompt regexes');
});

test('AgyTrustWatch detects live agy-trust.screen.txt fixture and Tepig snip prompt (plain + ANSI chunks)', async () => {
  const watch = new AgyTrustWatch();
  assert.equal(watch.observe('tepig', LIVE_FIXTURE, SNIP_CWD, 100, 1_000), true);
  assert.equal(watch.observe('tepig', LIVE_FIXTURE, SNIP_CWD, 100, 1_050), false);
  assert.deepEqual(watch.get('tepig', 100), { cwd: SNIP_CWD });

  const watch2 = new AgyTrustWatch();
  assert.equal(watch2.observe('tepig', SNIP_PROMPT, SNIP_CWD, 200, 2_000), true);
  assert.equal(watch2.observe('tepig', LIVE_QUOTED, SNIP_CWD, 300, 3_000), false);

  const term = new AgyRefusalTerminal();
  const watch3 = new AgyTrustWatch();
  let screen = '';
  for (let i = 0; i < SNIP_STYLED.length; i += 9) screen = await screenOf(term, SNIP_STYLED.slice(i, i + 9));
  assert.equal(watch3.observe('tepig', screen, SNIP_CWD, 400, 4_000), true);
  assert.deepEqual(watch3.get('tepig', 400), { cwd: SNIP_CWD });
  term.dispose();
});

test('trust prompt records an agent-scoped engine failure that survives teardown clear() for re-pick', () => {
  const watch = new AgyTrustWatch();
  const t0 = 10_000;
  assert.equal(watch.observe('tepig', SNIP_PROMPT, SNIP_CWD, 100, t0), true);

  assert.equal(typeof watch.isFailed, 'function', 'AgyTrustWatch must expose isFailed(agentId, now)');
  assert.equal(typeof watch.failure, 'function', 'AgyTrustWatch must expose failure(agentId, now)');
  assert.equal(watch.isFailed('tepig', t0), true);
  assert.equal(watch.isFailed('other-worker', t0), false, 'failure must be scoped to that worker only');

  const fail = watch.failure('tepig', t0);
  assert.equal(fail.cwd, SNIP_CWD);
  assert.equal(fail.launchAt, 100);
  assert.ok(fail.untilMs > t0, 'failure hold must have a future expiry');

  // teardownPty calls watch.clear(agentId) before the worker wakes and re-picks;
  // the failure hold must survive so the re-pick avoids antigravity.
  watch.clear('tepig');
  assert.equal(watch.get('tepig', 100), undefined);
  assert.equal(watch.isFailed('tepig', t0 + 1_000), true);

  // Expiry lifts the failure hold.
  assert.equal(watch.isFailed('tepig', fail.untilMs), false);

  // A subsequent successful agy launch (resolve) also clears the failure.
  assert.equal(watch.observe('tepig', SNIP_PROMPT, SNIP_CWD, 200, t0 + 2_000), true);
  assert.equal(watch.isFailed('tepig', t0 + 2_000), true);
  watch.resolve('tepig', 200);
  assert.equal(watch.isFailed('tepig', t0 + 2_500), false);
});

test('index.ts backstop logs agy-folder-trust-stall, triggers limit beat, and blocks antigravity re-pick for that worker', () => {
  const indexSrc = indexSource();

  const stallIdx = indexSrc.indexOf("kind: 'agy-folder-trust-stall'");
  assert.ok(stallIdx > 0, 'index.ts must log agy-folder-trust-stall');
  const stallBlock = indexSrc.slice(stallIdx, stallIdx + 260);
  assert.match(stallBlock, /scheduleLimitBeat\(/, 'detecting a trust prompt must schedule a limit beat to re-pick immediately');

  const refusedStart = indexSrc.indexOf('function refusedEntry(');
  const refusedBlock = indexSrc.slice(refusedStart, refusedStart + 800);
  assert.match(refusedBlock, /agyTrustWatch\.isFailed\(/, 'refusedEntry must block antigravity for a trust-failed worker');

  const decideStart = indexSrc.indexOf('const decide = (a: LimitAgentView');
  const decideBlock = indexSrc.slice(decideStart, decideStart + 1800);
  assert.match(decideBlock, /agyTrustWatch\.failure\(/, 'limit beat decide() must switch a trust-failed antigravity worker');
});
