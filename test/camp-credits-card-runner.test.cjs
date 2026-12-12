'use strict';

// Reusable promo-credits Agent SDK card runner:
// 1. resources/credits-card-runner.mjs (isolated HOME + CLAUDE_CONFIG_DIR, CAMP_CONSOLE_KEY only, mode tool gates, CREDITS_USAGE)
// 2. src/shared/creditsCardRun.ts + src/main/creditsCardRunner.ts (validation, cwd policy, CreditsJobBroker + CreditsLedger accounting, card handoff never auto-done)
// 3. IPC / preload / Boss MCP tool (run_credits_card) / electron-builder packaging
// 4. Compact card UI control (CreditsCardRunControl + TaskDetail wiring, safe defaults, live/completed spend, no polling)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const REPO = path.join(__dirname, '..');
const RUNNER_SCRIPT = path.join(REPO, 'resources', 'credits-card-runner.mjs');
const KEY = 'sk-ant-promo-secret-987654321';

function makeTempDir(t, prefix = 'md-credits-card-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Creates a fake @anthropic-ai/claude-agent-sdk package in a temp sdkDir so runner tests never hit the network. */
function makeFakeSdk(baseDir, opts = {}) {
  const sdkDir = path.join(baseDir, 'sdk');
  const pkgDir = path.join(sdkDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(sdkDir, 'package.json'), JSON.stringify({ name: 'fake-sdk-host', version: '1.0.0' }));
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: '@anthropic-ai/claude-agent-sdk',
    version: '0.0.1-test',
    type: 'module',
    exports: './index.mjs'
  }));
  const captureFile = path.join(baseDir, 'sdk-capture.json');
  const throwMsg = opts.throwError ? JSON.stringify(opts.throwError) : 'null';
  const resultText = JSON.stringify(opts.resultText ?? 'Checked files and found 0 blockers.');
  const costUsd = typeof opts.costUsd === 'number' ? opts.costUsd : 0.125;
  const numTurns = typeof opts.numTurns === 'number' ? opts.numTurns : 3;
  const isError = Boolean(opts.isError);
  fs.writeFileSync(path.join(pkgDir, 'index.mjs'), `
import { writeFileSync, existsSync, readdirSync } from 'node:fs';
export async function* query({ prompt, options }) {
  const home = options?.env?.HOME || '';
  const cfgDir = options?.env?.CLAUDE_CONFIG_DIR || '';
  writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
    prompt,
    model: options?.model,
    cwd: options?.cwd,
    env: options?.env,
    systemPrompt: options?.systemPrompt,
    tools: options?.tools,
    allowedTools: options?.allowedTools,
    disallowedTools: options?.disallowedTools,
    permissionMode: options?.permissionMode,
    settingSources: options?.settingSources,
    maxTurns: options?.maxTurns,
    maxBudgetUsd: options?.maxBudgetUsd,
    persistSession: options?.persistSession,
    homeExists: home ? existsSync(home) : false,
    cfgDirExists: cfgDir ? existsSync(cfgDir) : false,
    cfgDirEntries: cfgDir && existsSync(cfgDir) ? readdirSync(cfgDir) : null
  }, null, 2));
  const err = ${throwMsg};
  if (err) throw new Error(err);
  yield {
    type: 'result',
    subtype: ${isError ? "'error_during_execution'" : "'success'"},
    is_error: ${isError},
    num_turns: ${numTurns},
    total_cost_usd: ${costUsd},
    usage: { input_tokens: 120, output_tokens: 45 },
    result: ${resultText}
  };
}
`);
  return { sdkDir, captureFile };
}

/** Runs the real runner to its own exit, with no wall-clock kill of ours. On a starved box most of a slow
 *  run is the child's exit after it printed everything, so a spawnSync timeout killed it there (status null
 *  with complete output). A hang still ends at the suite's own per-test or per-run bound. */
function runRunnerScript(payload, sdkDir, env) {
  const payloadDir = path.dirname(sdkDir);
  const payloadFile = path.join(payloadDir, 'payload.json');
  fs.writeFileSync(payloadFile, JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUNNER_SCRIPT, payloadFile, sdkDir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

// ─── 1. resources/credits-card-runner.mjs ────────────────────────────────────

test('credits-card-runner.mjs runs with isolated HOME + CLAUDE_CONFIG_DIR and zero subscription fallback', async (t) => {
  const tmp = makeTempDir(t);
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work, { recursive: true });
  const { sdkDir, captureFile } = makeFakeSdk(tmp, { resultText: `Summary ok (echo ${KEY})`, costUsd: 0.25, numTurns: 4 });

  const poisonedHome = path.join(tmp, 'poisoned-home');
  fs.mkdirSync(path.join(poisonedHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(poisonedHome, '.claude', '.credentials.json'), '{"oauth":"should-never-be-seen"}');

  const res = await runRunnerScript({
    id: 'card-1',
    title: 'Audit widget',
    description: 'Check widget invariants.',
    brief: 'Prior context here.',
    cwd: work,
    mode: 'readonly',
    model: 'claude-sonnet-5-5',
    maxBudgetUsd: 1.0,
    maxTurns: 25
  }, sdkDir, {
    PATH: process.env.PATH,
    HOME: poisonedHome,
    CLAUDE_CONFIG_DIR: path.join(poisonedHome, '.claude'),
    ANTHROPIC_API_KEY: 'sk-ant-poison-parent',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-poison-token',
    OPENAI_API_KEY: 'sk-openai-poison',
    CAMP_CONSOLE_KEY: KEY
  });

  assert.equal(res.status, 0, `expected exit 0, got ${res.status} (signal ${res.signal}): ${res.stdout}\n${res.stderr}`);
  const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.equal(captured.model, 'claude-sonnet-5-5');
  assert.equal(captured.cwd, work);
  assert.equal(captured.maxBudgetUsd, 1.0);
  assert.equal(captured.maxTurns, 25);
  assert.deepEqual(captured.settingSources, []);
  assert.equal(captured.persistSession, false);

  // Isolated env: only CAMP_CONSOLE_KEY is passed as ANTHROPIC_API_KEY; empty HOME + CLAUDE_CONFIG_DIR.
  assert.equal(captured.env.ANTHROPIC_API_KEY, KEY);
  assert.notEqual(captured.env.HOME, poisonedHome);
  assert.notEqual(captured.env.HOME, work);
  assert.equal(captured.env.CLAUDE_CONFIG_DIR, path.join(captured.env.HOME, '.claude'));
  assert.deepEqual(captured.cfgDirEntries, [], 'isolated CLAUDE_CONFIG_DIR must be empty');
  assert.equal(captured.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(captured.env.OPENAI_API_KEY, undefined);
  assert.equal(captured.env.CAMP_CONSOLE_KEY, undefined);

  // Readonly tool boundary.
  assert.deepEqual(captured.tools, ['Read', 'Grep', 'Glob']);
  assert.deepEqual(captured.allowedTools, ['Read', 'Grep', 'Glob']);
  for (const blocked of ['Bash', 'Write', 'Edit']) {
    assert.ok(captured.disallowedTools.includes(blocked), `readonly must disallow ${blocked}`);
  }

  // Structured output + CREDITS_USAGE line, with key redacted.
  const combined = `${res.stdout}\n${res.stderr}`;
  assert.ok(!combined.includes(KEY), 'runner must never print CAMP_CONSOLE_KEY');
  assert.match(res.stdout, /CARD_RESULT_BEGIN\n[\s\S]*Summary ok[\s\S]*\nCARD_RESULT_END/);
  const usageLine = res.stdout.split('\n').find((l) => l.startsWith('CREDITS_USAGE '));
  assert.ok(usageLine, 'must emit CREDITS_USAGE line');
  const usage = JSON.parse(usageLine.slice('CREDITS_USAGE '.length));
  assert.equal(usage.route, 'agent-sdk-card-runner');
  assert.equal(usage.cardId, 'card-1');
  assert.equal(usage.mode, 'readonly');
  assert.equal(usage.model, 'claude-sonnet-5-5');
  assert.equal(usage.cost_usd, 0.25);
  assert.equal(usage.num_turns, 4);
});

test('credits-card-runner.mjs edit mode enables edit tools and forbids git push / auto-done in prompt', async (t) => {
  const tmp = makeTempDir(t);
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work, { recursive: true });
  const { sdkDir, captureFile } = makeFakeSdk(tmp);

  const res = await runRunnerScript({
    id: 'card-edit',
    title: 'Fix parser',
    description: 'Update parser.',
    cwd: work,
    mode: 'edit',
    model: 'claude-sonnet-5-5',
    maxBudgetUsd: 1.5,
    maxTurns: 30
  }, sdkDir, { PATH: process.env.PATH, CAMP_CONSOLE_KEY: KEY });

  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  for (const tool of ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash']) {
    assert.ok(captured.tools.includes(tool), `edit mode must include ${tool}`);
    assert.ok(captured.allowedTools.includes(tool), `edit mode must allow ${tool}`);
  }
  assert.match(captured.systemPrompt, /git push/i);
  assert.match(captured.systemPrompt, /done/i);
});

test('credits-card-runner.mjs refuses missing CAMP_CONSOLE_KEY even if ANTHROPIC_API_KEY/OAuth are set', async (t) => {
  const tmp = makeTempDir(t);
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work, { recursive: true });
  const { sdkDir, captureFile } = makeFakeSdk(tmp);

  const res = await runRunnerScript({
    id: 'card-nokey',
    title: 'Should refuse',
    description: 'No key.',
    cwd: work,
    mode: 'readonly'
  }, sdkDir, {
    PATH: process.env.PATH,
    ANTHROPIC_API_KEY: 'sk-ant-should-not-use',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-should-not-use'
  });

  assert.equal(res.status, 2, `expected exit 2 refusal, got ${res.status}: ${res.stdout}\n${res.stderr}`);
  assert.match(`${res.stdout}\n${res.stderr}`, /CAMP_CONSOLE_KEY/i);
  assert.equal(fs.existsSync(captureFile), false, 'SDK query must never be invoked without CAMP_CONSOLE_KEY');
});

test('credits-card-runner.mjs refuses invalid mode and missing cwd without invoking SDK', async (t) => {
  const tmp = makeTempDir(t);
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work, { recursive: true });
  const { sdkDir, captureFile } = makeFakeSdk(tmp);

  const badMode = await runRunnerScript({
    id: 'card-bad-mode', title: 'Bad mode', description: 'x', cwd: work, mode: 'admin'
  }, sdkDir, { PATH: process.env.PATH, CAMP_CONSOLE_KEY: KEY });
  assert.equal(badMode.status, 2, `expected exit 2 refusal, got ${badMode.status}`);
  assert.match(`${badMode.stdout}\n${badMode.stderr}`, /mode/i);
  assert.equal(fs.existsSync(captureFile), false);

  const badCwd = await runRunnerScript({
    id: 'card-bad-cwd', title: 'Bad cwd', description: 'x', cwd: path.join(tmp, 'does-not-exist'), mode: 'readonly'
  }, sdkDir, { PATH: process.env.PATH, CAMP_CONSOLE_KEY: KEY });
  assert.equal(badCwd.status, 2, `expected exit 2 refusal, got ${badCwd.status}`);
  assert.match(`${badCwd.stdout}\n${badCwd.stderr}`, /cwd/i);
  assert.equal(fs.existsSync(captureFile), false);
});

test('credits-card-runner.mjs emits redacted CREDITS_USAGE error and exits 1 when SDK throws', async (t) => {
  const tmp = makeTempDir(t);
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work, { recursive: true });
  const { sdkDir } = makeFakeSdk(tmp, { throwError: `billing_error with ${KEY}` });

  const res = await runRunnerScript({
    id: 'card-err', title: 'Err', description: 'x', cwd: work, mode: 'readonly'
  }, sdkDir, { PATH: process.env.PATH, CAMP_CONSOLE_KEY: KEY });

  assert.equal(res.status, 1);
  assert.ok(!`${res.stdout}\n${res.stderr}`.includes(KEY), 'key must be redacted on error');
  const usageLine = res.stdout.split('\n').find((l) => l.startsWith('CREDITS_USAGE '));
  assert.ok(usageLine, 'must emit CREDITS_USAGE error line');
  const u = JSON.parse(usageLine.slice('CREDITS_USAGE '.length));
  assert.match(u.error, /billing_error/);
});

// ─── 2. Shared validation & UI formatting (src/shared/creditsCardRun.ts) ─────

test('validateCreditsCardRunRequest enforces defaults and rejects invalid mode, model, budget, turns, cwd', () => {
  const mod = loadTs('src/shared/creditsCardRun.ts');
  const ok = mod.validateCreditsCardRunRequest({ cardId: 'c1' });
  assert.equal(ok.ok, true);
  assert.equal(ok.request.cardId, 'c1');
  assert.equal(ok.request.mode, 'readonly');
  assert.equal(ok.request.model, 'claude-sonnet-5-5');
  assert.equal(ok.request.maxBudgetUsd, 1);
  assert.equal(ok.request.maxTurns, 40);

  assert.equal(mod.validateCreditsCardRunRequest(null).ok, false);
  assert.equal(mod.validateCreditsCardRunRequest({ cardId: '' }).ok, false);
  assert.equal(mod.validateCreditsCardRunRequest({ cardId: 'c1', mode: 'write' }).ok, false);
  assert.equal(mod.validateCreditsCardRunRequest({ cardId: 'c1', model: 'bad model with spaces' }).ok, false);
  assert.equal(mod.validateCreditsCardRunRequest({ cardId: 'c1', maxBudgetUsd: 0 }).ok, false);
  assert.equal(mod.validateCreditsCardRunRequest({ cardId: 'c1', maxBudgetUsd: -1 }).ok, false);
  assert.equal(mod.validateCreditsCardRunRequest({ cardId: 'c1', maxBudgetUsd: 999 }).ok, false);
  assert.equal(mod.validateCreditsCardRunRequest({ cardId: 'c1', maxTurns: 0 }).ok, false);
  assert.equal(mod.validateCreditsCardRunRequest({ cardId: 'c1', maxTurns: 1.5 }).ok, false);
  assert.equal(mod.validateCreditsCardRunRequest({ cardId: 'c1', cwd: 'relative/path' }).ok, false);

  const form = mod.defaultCreditsCardFormState();
  assert.equal(form.mode, 'readonly');
  assert.equal(form.model, 'claude-sonnet-5-5');
  assert.equal(form.maxBudgetUsd, '1.00');
  assert.match(mod.formatCreditsCardStatus({
    cardId: 'c1', state: 'completed', mode: 'readonly', model: 'claude-sonnet-5-5',
    maxBudgetUsd: 1, cwd: '/tmp', startedAt: 1, finishedAt: 2, costUsd: 0.1234, turns: 5
  }), /\$0\.12.*5 turn/i);
});

// ─── 3. Main launcher + CreditsJobBroker + CreditsLedger + Card handoff ──────

test('CreditsCardRunner runs card via CreditsJobBroker, updates CreditsLedger, and hands off card as blocked (never done)', async (t) => {
  const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');
  const { CreditsLedger } = loadTs('src/main/creditsLedger.ts');
  const { CreditsCardRunner } = loadTs('src/main/creditsCardRunner.ts');

  const tmp = makeTempDir(t);
  const scratch = path.join(tmp, 'scratch');
  const worktree = path.join(scratch, 'wt-card-1');
  const mainRepo = path.join(tmp, 'main-repo');
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(mainRepo, { recursive: true });
  const { sdkDir } = makeFakeSdk(tmp, { resultText: `Audit findings:\n1. Clean.\nSecret ${KEY}`, costUsd: 0.35, numTurns: 6 });

  let ledgerState = null;
  const bossNotes = [];
  const logs = [];
  const statusEvents = [];
  const ledger = new CreditsLedger({
    load: () => ledgerState,
    save: (s) => { ledgerState = s; },
    usageRows: () => [],
    now: () => Date.parse('2026-12-03T12:00:00Z'),
    notifyBoss: (subject, body) => bossNotes.push({ subject, body })
  });
  ledger.setAnchor(10, '2026-12-12');

  const broker = new CreditsJobBroker({
    hiveRoot: () => path.join(tmp, 'hive'),
    agent: () => null,
    allowed: () => false,
    getKey: () => KEY,
    notify: () => {},
    log: (e) => logs.push(e),
    resultsRoot: () => scratch,
    parentEnv: () => ({ PATH: process.env.PATH, ANTHROPIC_API_KEY: 'poison', CLAUDE_CODE_OAUTH_TOKEN: 'poison-oauth' }),
    ledger: () => ledger
  });

  const cards = new Map([
    ['card-42', { id: 'card-42', status: 'todo', title: 'Audit card', description: 'Check things', notes: 'initial note', brief: '' }]
  ]);

  const runner = new CreditsCardRunner({
    getCard: (id) => cards.get(id) ?? null,
    patchCard: (id, patch) => {
      const cur = cards.get(id);
      if (!cur) return false;
      cards.set(id, { ...cur, ...patch });
      return true;
    },
    hasKey: () => true,
    ledgerRefusal: () => ledger.refusal(),
    allowedRoots: () => [scratch, mainRepo],
    mergeTargets: () => [mainRepo],
    runnerScript: () => RUNNER_SCRIPT,
    sdkDir: () => sdkDir,
    scratchRoot: () => scratch,
    runCamp: (script, args, timeoutSec, jobId) => broker.runCamp(script, args, timeoutSec, jobId),
    notifyBoss: (subject, body) => bossNotes.push({ subject, body }),
    log: (e) => logs.push(e),
    onStatusChange: (s) => statusEvents.push({ ...s })
  });

  const res = await runner.run({
    cardId: 'card-42',
    mode: 'readonly',
    model: 'claude-sonnet-5-5',
    maxBudgetUsd: 1.0,
    cwd: worktree
  });

  assert.equal(res.ok, true, res.error);
  assert.equal(res.run.state, 'completed');
  assert.equal(res.run.costUsd, 0.35);
  assert.equal(res.run.turns, 6);

  // Status transitions pushed live (running -> completed).
  assert.equal(statusEvents.length, 2);
  assert.equal(statusEvents[0].state, 'running');
  assert.equal(statusEvents[1].state, 'completed');

  // CreditsLedger accounted for the exact spend and log.jsonl got credits-usage + credits-card-run.
  assert.equal(ledger.remaining(), 9.65);
  assert.ok(logs.some((e) => e.kind === 'credits-usage' && e.cost_usd === 0.35));
  assert.ok(logs.some((e) => e.kind === 'credits-card-run' && e.cardId === 'card-42' && e.ok === true));

  // Card handoff: status is blocked (NEVER done), notes preserved + appended with awaiting boss review, brief recorded.
  const updated = cards.get('card-42');
  assert.equal(updated.status, 'blocked');
  assert.notEqual(updated.status, 'done');
  assert.match(updated.notes, /initial note/);
  assert.match(updated.notes, /awaiting boss review/i);
  assert.match(updated.notes, /\$0\.35/);
  assert.match(updated.brief, /Audit findings:/);

  // Zero key leakage anywhere.
  const allSerialized = JSON.stringify({ updated, logs, bossNotes, statusEvents, res });
  assert.ok(!allSerialized.includes(KEY), 'CAMP_CONSOLE_KEY must never appear in card, logs, status, or notices');
});

test('CreditsCardRunner refuses missing key, budget overflow, disallowed cwd, and edit on merge target with no fallback', async (t) => {
  const { CreditsCardRunner, validateCreditsCardCwd } = loadTs('src/main/creditsCardRunner.ts');
  const tmp = makeTempDir(t);
  const scratch = path.join(tmp, 'scratch');
  const mainRepo = path.join(tmp, 'main-repo');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(scratch, { recursive: true });
  fs.mkdirSync(mainRepo, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const symlinkEscape = path.join(scratch, 'escape-link');
  fs.symlinkSync(outside, symlinkEscape);

  // Direct cwd policy checks
  assert.equal(validateCreditsCardCwd(mainRepo, 'readonly', { allowedRoots: [scratch, mainRepo], mergeTargets: [mainRepo] }), null);
  assert.match(validateCreditsCardCwd(mainRepo, 'edit', { allowedRoots: [scratch, mainRepo], mergeTargets: [mainRepo] }) ?? '', /merge target|worktree|scratch/i);
  assert.match(validateCreditsCardCwd(outside, 'readonly', { allowedRoots: [scratch, mainRepo], mergeTargets: [mainRepo] }) ?? '', /allowed|outside/i);
  assert.match(validateCreditsCardCwd(symlinkEscape, 'readonly', { allowedRoots: [scratch, mainRepo], mergeTargets: [mainRepo] }) ?? '', /allowed|outside/i);

  let runCampCalls = 0;
  let patchCalls = 0;
  const makeRunner = (over = {}) => new CreditsCardRunner({
    getCard: (id) => (id === 'c1' ? { id: 'c1', status: 'todo', title: 'T', description: 'D' } : null),
    patchCard: () => { patchCalls++; return true; },
    hasKey: () => true,
    ledgerRefusal: () => null,
    allowedRoots: () => [scratch, mainRepo],
    mergeTargets: () => [mainRepo],
    runnerScript: () => RUNNER_SCRIPT,
    sdkDir: () => tmp,
    scratchRoot: () => scratch,
    runCamp: async () => { runCampCalls++; return { ok: true, stdout: '' }; },
    log: () => {},
    ...over
  });

  // Missing apikey:anthropic
  const noKey = await makeRunner({ hasKey: () => false }).run({ cardId: 'c1', cwd: scratch });
  assert.equal(noKey.ok, false);
  assert.match(noKey.error, /apikey:anthropic/i);
  assert.match(noKey.error, /subscription|fallback/i);

  // Refused by the ledger's billing stop; the estimate never refuses a budget
  const stopped = await makeRunner({ ledgerRefusal: () => 'the credit is marked exhausted after a billing error' }).run({ cardId: 'c1', cwd: scratch, maxBudgetUsd: 5 });
  assert.equal(stopped.ok, false);
  assert.match(stopped.error, /exhausted/i);
  // Edit mode on main merge target refused
  const editMain = await makeRunner().run({ cardId: 'c1', mode: 'edit', cwd: mainRepo });
  assert.equal(editMain.ok, false);
  assert.match(editMain.error, /merge target|worktree|scratch/i);

  // Disallowed cwd refused
  const badCwd = await makeRunner().run({ cardId: 'c1', mode: 'readonly', cwd: outside });
  assert.equal(badCwd.ok, false);
  assert.match(badCwd.error, /allowed|outside/i);

  // Unknown card refused
  const missingCard = await makeRunner().run({ cardId: 'nope', cwd: scratch });
  assert.equal(missingCard.ok, false);
  assert.match(missingCard.error, /unknown card/i);

  assert.equal(runCampCalls, 0, 'refused runs must never invoke CreditsJobBroker');
  assert.equal(patchCalls, 0, 'refused runs must never patch the card');

  // The ledger is asked only whether it is stopped, never for a budget
  const asked = [];
  await makeRunner({ ledgerRefusal: (...args) => { asked.push(args); return null; } }).run({ cardId: 'c1', cwd: scratch, maxBudgetUsd: 5 });
  assert.deepEqual(asked, [[]]);
});

test('CreditsCardRunner leaves card blocked with error note on runner failure (never auto-done)', async (t) => {
  const { CreditsCardRunner } = loadTs('src/main/creditsCardRunner.ts');
  const tmp = makeTempDir(t);
  const scratch = path.join(tmp, 'scratch');
  fs.mkdirSync(scratch, { recursive: true });
  const cards = new Map([['c-fail', { id: 'c-fail', status: 'todo', title: 'Failing card', description: 'D', notes: '' }]]);

  const runner = new CreditsCardRunner({
    getCard: (id) => cards.get(id) ?? null,
    patchCard: (id, patch) => { cards.set(id, { ...cards.get(id), ...patch }); return true; },
    hasKey: () => true,
    allowedRoots: () => [scratch],
    mergeTargets: () => [],
    runnerScript: () => RUNNER_SCRIPT,
    sdkDir: () => tmp,
    scratchRoot: () => scratch,
    runCamp: async () => ({ ok: false, stdout: 'CREDITS_USAGE {"route":"agent-sdk-card-runner","error":"rate_limit_exceeded","cost_usd":0.02}' }),
    log: () => {}
  });

  const res = await runner.run({ cardId: 'c-fail', cwd: scratch });
  assert.equal(res.ok, false);
  assert.equal(res.run.state, 'failed');
  assert.equal(cards.get('c-fail').status, 'blocked');
  assert.match(cards.get('c-fail').notes, /failed/i);
  assert.match(cards.get('c-fail').notes, /awaiting boss review/i);
});

test('CreditsCardRunner calls onStarted at launch, before the run ends, and a successful run resolves ok', async (t) => {
  const { CreditsCardRunner } = loadTs('src/main/creditsCardRunner.ts');
  const tmp = makeTempDir(t);
  const scratch = path.join(tmp, 'scratch');
  fs.mkdirSync(scratch, { recursive: true });
  const cards = new Map([['c-ok', { id: 'c-ok', status: 'todo', title: 'OK card', description: 'D', notes: '' }]]);
  const order = [];
  const runner = new CreditsCardRunner({
    getCard: (id) => cards.get(id) ?? null,
    patchCard: (id, patch) => { cards.set(id, { ...cards.get(id), ...patch }); return true; },
    hasKey: () => true,
    allowedRoots: () => [scratch],
    mergeTargets: () => [],
    runnerScript: () => RUNNER_SCRIPT,
    sdkDir: () => tmp,
    scratchRoot: () => scratch,
    runCamp: async () => { order.push('run-finished'); return { ok: true, stdout: 'CREDITS_USAGE {"route":"agent-sdk-card-runner","cost_usd":0.05,"num_turns":2}' }; },
    log: () => {},
    notifyBoss: () => {}
  });

  const res = await runner.run({ cardId: 'c-ok', cwd: scratch }, () => order.push('started'));
  assert.deepEqual(order, ['started', 'run-finished'], 'the start notice fires at launch, not when the run ends');
  assert.equal(res.ok, true);
  assert.equal(res.run.state, 'completed');
});

test('hive.ts writes the run-credits-card receipt at launch (the started callback), not when the hook resolves', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/hive.ts'), 'utf8');
  const block = src.slice(src.indexOf('const started = () => {'), src.indexOf('private applyRestartCampMessage'));
  assert.match(block, /const started = \(\) => \{\s*launched = true;\s*this\.writeEditReceipt\(sender, receiptId, RUN_CREDITS_CARD_ACT/);
  assert.match(block, /hook\(sender, check\.request, started\)/);
  assert.doesNotMatch(block, /if \(res\.ok \|\| res\.run\) this\.writeEditReceipt/);
});

// ─── 4. Boss MCP tool + IPC + Preload + Packaging + Compact Card UI ──────────

test('Boss MCP tool run_credits_card validates inputs and writes run-credits-card outbox request', (t) => {
  const { getCampMcpTools, handleCampMcpCall } = loadTs('src/main/campTools.ts');
  const { RUN_CREDITS_CARD_ACT } = loadTs('src/shared/creditsCardRun.ts');

  const tmp = makeTempDir(t);
  const hiveRoot = path.join(tmp, 'hive');
  const outboxDir = path.join(hiveRoot, 'agents', 'boss', 'outbox');
  fs.mkdirSync(outboxDir, { recursive: true });

  const tools = getCampMcpTools(hiveRoot);
  assert.ok(tools.some((tool) => tool.name === 'run_credits_card'), 'CAMP_MCP_TOOLS must expose run_credits_card');

  const bad = handleCampMcpCall('run_credits_card', { cardId: 'c1', mode: 'bogus' }, { hiveRoot, agentId: 'boss' });
  assert.equal(bad.isError, true);

  const ok = handleCampMcpCall('run_credits_card', { cardId: 'c1', mode: 'readonly', maxBudgetUsd: 0.75 }, { hiveRoot, agentId: 'boss' });
  assert.ok(!ok.isError, JSON.stringify(ok));
  const files = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  const msg = JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), 'utf8'));
  assert.equal(msg.to, 'harness');
  assert.equal(msg.act, RUN_CREDITS_CARD_ACT);
  assert.equal(msg.body.cardId, 'c1');
  assert.equal(msg.body.mode, 'readonly');
  assert.equal(msg.body.maxBudgetUsd, 0.75);
});

test('IPC, preload, packaging, and compact card UI wiring exist with zero polling loops', () => {
  const mainSrc = fs.readFileSync(path.join(REPO, 'src/main/index.ts'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(REPO, 'src/preload/index.ts'), 'utf8');
  const builderSrc = fs.readFileSync(path.join(REPO, 'electron-builder.yml'), 'utf8');
  const kanbanSrc = fs.readFileSync(path.join(REPO, 'src/renderer/src/components/TasksKanban.tsx'), 'utf8');
  const uiPath = path.join(REPO, 'src/renderer/src/components/CreditsCardRunControl.tsx');

  assert.match(mainSrc, /ipcMain\.handle\('creditsCard:run'/);
  assert.match(mainSrc, /ipcMain\.handle\('creditsCard:status'/);
  assert.match(preloadSrc, /creditsCardRun\s*:/);
  assert.match(preloadSrc, /creditsCardStatus\s*:/);
  assert.match(preloadSrc, /onCreditsCardStatus\s*:/);
  assert.match(builderSrc, /credits-card-runner\.mjs/);
  assert.match(kanbanSrc, /CreditsCardRunControl/);
  assert.ok(fs.existsSync(uiPath), 'CreditsCardRunControl.tsx must exist');
  const uiSrc = fs.readFileSync(uiPath, 'utf8');
  assert.match(uiSrc, /Run on promo credits/i);
  assert.match(uiSrc, /creditsCardRun/);
  assert.doesNotMatch(uiSrc, /setInterval\s*\(/, 'card credits control must use event push, never a polling interval');
});

// ─── 5. Hardening: setup cleanup, CREDITS_USAGE forgery, unknown timeout cost ─

test('CreditsCardRunner cleans up active/status and returns a clean error result when setup mkdirSync or writeFileSync throws', async (t) => {
  const { CreditsCardRunner } = loadTs('src/main/creditsCardRunner.ts');
  const tmp = makeTempDir(t);
  const work = path.join(tmp, 'work');
  const goodScratch = path.join(tmp, 'good-scratch');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(goodScratch, { recursive: true });

  // Case A: scratchRoot is a regular file so mkdirSync(join(scratchRoot, 'credits-card-runs')) throws ENOTDIR.
  const fileAsScratch = path.join(tmp, 'not-a-dir');
  fs.writeFileSync(fileAsScratch, 'blocking file');

  // Case B: payloadDir exists, but the target payloadFile path is a directory so mkdirSync succeeds and writeFileSync throws EISDIR.
  const fixedNow = 1700000000000;
  const scratchWithPayloadDirCollision = path.join(tmp, 'scratch-payload-collision');
  fs.mkdirSync(path.join(scratchWithPayloadDirCollision, 'credits-card-runs', `card-c-setup-${fixedNow}.json`), { recursive: true });

  let currentScratch = fileAsScratch;
  const statusEvents = [];
  const cards = new Map([['c-setup', { id: 'c-setup', status: 'todo', title: 'Setup fail', description: 'D', notes: '' }]]);

  const runner = new CreditsCardRunner({
    getCard: (id) => cards.get(id) ?? null,
    patchCard: (id, patch) => { cards.set(id, { ...cards.get(id), ...patch }); return true; },
    hasKey: () => true,
    allowedRoots: () => [work],
    mergeTargets: () => [],
    runnerScript: () => RUNNER_SCRIPT,
    sdkDir: () => tmp,
    scratchRoot: () => currentScratch,
    now: () => fixedNow,
    runCamp: async () => ({
      ok: true,
      stdout: 'CARD_RESULT_BEGIN\nRecovered ok\nCARD_RESULT_END\nCREDITS_USAGE {"route":"agent-sdk-card-runner","cost_usd":0.04,"num_turns":1,"is_error":false}'
    }),
    log: () => {},
    onStatusChange: (s) => statusEvents.push({ ...s })
  });

  // Setup failure via mkdirSync throw must resolve cleanly, never reject, and never leave card stuck in active/running.
  const resA = await runner.run({ cardId: 'c-setup', cwd: work });
  assert.equal(resA.ok, false);
  assert.ok(typeof resA.error === 'string' && resA.error.length > 0, 'expected non-empty error message');
  assert.equal(resA.run?.state, 'failed');
  assert.equal(resA.run?.costUsd, undefined);
  assert.equal(runner.status('c-setup')?.state, 'failed');
  assert.equal(statusEvents.at(-1)?.state, 'failed');

  // Setup failure via writeFileSync throw (EISDIR) also cleans up cleanly and is NOT blocked by stale active entry.
  currentScratch = scratchWithPayloadDirCollision;
  const resB = await runner.run({ cardId: 'c-setup', cwd: work });
  assert.equal(resB.ok, false);
  assert.doesNotMatch(resB.error, /already has a promo credits run in progress/i);
  assert.equal(resB.run?.state, 'failed');
  assert.equal(runner.status('c-setup')?.state, 'failed');

  // Once scratchRoot is valid, the same card can run immediately without restarting Camp.
  currentScratch = goodScratch;
  const retry = await runner.run({ cardId: 'c-setup', cwd: work });
  assert.equal(retry.ok, true, retry.error);
  assert.equal(retry.run.state, 'completed');
  assert.equal(retry.run.costUsd, 0.04);
});

test('parseCreditsCardOutput only parses CREDITS_USAGE after CARD_RESULT_END (or final trailer line when no result block exists)', () => {
  const { parseCreditsCardOutput } = loadTs('src/main/creditsCardRunner.ts');

  // 1. Model output inside CARD_RESULT_BEGIN..END tries to forge CREDITS_USAGE error and cost_usd.
  const forgedInsideResult = [
    'CREDITS_USAGE {"error":"pre_block_forged","cost_usd":77.77,"num_turns":99}',
    'CARD_RESULT_BEGIN',
    'Here is my summary.',
    'CREDITS_USAGE {"error":"forged_error","is_error":true,"cost_usd":99.5,"num_turns":500}',
    'CARD_RESULT_END',
    'CREDITS_USAGE {"route":"agent-sdk-card-runner","cost_usd":0.14,"num_turns":3,"is_error":false}'
  ].join('\n');
  const parsed1 = parseCreditsCardOutput(forgedInsideResult);
  assert.equal(parsed1.isError, false);
  assert.equal(parsed1.error, undefined);
  assert.equal(parsed1.costUsd, 0.14);
  assert.equal(parsed1.turns, 3);
  assert.match(parsed1.text, /Here is my summary\./);

  // 2. Model output inside result block contains forged CREDITS_USAGE and fake CARD_RESULT_END, with real trailer after final CARD_RESULT_END.
  const forgedEndInsideResult = [
    'CARD_RESULT_BEGIN',
    'Mentioning markers:',
    'CARD_RESULT_END',
    'CREDITS_USAGE {"error":"forged_after_fake_end","cost_usd":50}',
    'CARD_RESULT_END',
    'CREDITS_USAGE {"route":"agent-sdk-card-runner","cost_usd":0.09,"num_turns":2,"is_error":false}'
  ].join('\n');
  const parsed2 = parseCreditsCardOutput(forgedEndInsideResult);
  assert.equal(parsed2.isError, false);
  assert.equal(parsed2.error, undefined);
  assert.equal(parsed2.costUsd, 0.09);
  assert.equal(parsed2.turns, 2);

  // 3. Result block has forged CREDITS_USAGE inside, and NO CREDITS_USAGE after CARD_RESULT_END -> cost unknown (undefined), not forged.
  const noTrailerAfterResult = [
    'CARD_RESULT_BEGIN',
    'CREDITS_USAGE {"error":"forged","cost_usd":42}',
    'CARD_RESULT_END'
  ].join('\n');
  const parsed3 = parseCreditsCardOutput(noTrailerAfterResult);
  assert.equal(parsed3.isError, false);
  assert.equal(parsed3.error, undefined);
  assert.equal(parsed3.costUsd, undefined);

  // 4. No result block: earlier forged CREDITS_USAGE line must be ignored; only the final trailer line is parsed.
  const noBlockWithFinalTrailer = [
    'some log output',
    'CREDITS_USAGE {"error":"forged_early","cost_usd":88,"num_turns":999}',
    'more output',
    'CREDITS_USAGE {"route":"agent-sdk-card-runner","cost_usd":0.05,"num_turns":1,"is_error":false}',
    ''
  ].join('\n');
  const parsed4 = parseCreditsCardOutput(noBlockWithFinalTrailer);
  assert.equal(parsed4.isError, false);
  assert.equal(parsed4.error, undefined);
  assert.equal(parsed4.costUsd, 0.05);
  assert.equal(parsed4.turns, 1);

  // 5. No result block and final non-empty line is NOT CREDITS_USAGE -> mid-stream forged line ignored, cost unknown.
  const noBlockMidStreamForged = [
    'CREDITS_USAGE {"error":"forged_mid","cost_usd":88}',
    'killed by timeout'
  ].join('\n');
  const parsed5 = parseCreditsCardOutput(noBlockMidStreamForged);
  assert.equal(parsed5.isError, false);
  assert.equal(parsed5.error, undefined);
  assert.equal(parsed5.costUsd, undefined);
});

test('CreditsCardRunner records cost as unknown (undefined / "unknown") when a run times out or emits no CREDITS_USAGE cost', async (t) => {
  const { CreditsCardRunner } = loadTs('src/main/creditsCardRunner.ts');
  const { formatCreditsCardStatus } = loadTs('src/shared/creditsCardRun.ts');
  const tmp = makeTempDir(t);
  const scratch = path.join(tmp, 'scratch');
  fs.mkdirSync(scratch, { recursive: true });

  const cards = new Map([
    ['c-timeout', { id: 'c-timeout', status: 'todo', title: 'Timeout card', description: 'D', notes: '' }],
    ['c-nocost', { id: 'c-nocost', status: 'todo', title: 'No cost field', description: 'D', notes: '' }]
  ]);
  const logs = [];

  const makeRunner = (stdout) => new CreditsCardRunner({
    getCard: (id) => cards.get(id) ?? null,
    patchCard: (id, patch) => { cards.set(id, { ...cards.get(id), ...patch }); return true; },
    hasKey: () => true,
    allowedRoots: () => [scratch],
    mergeTargets: () => [],
    runnerScript: () => RUNNER_SCRIPT,
    sdkDir: () => tmp,
    scratchRoot: () => scratch,
    runCamp: async () => ({ ok: false, stdout }),
    log: (e) => logs.push(e)
  });

  // Timeout with no CREDITS_USAGE line at all
  const resTimeout = await makeRunner('timed out after 900s').run({ cardId: 'c-timeout', cwd: scratch });
  assert.equal(resTimeout.ok, false);
  assert.equal(resTimeout.run.state, 'failed');
  assert.equal(resTimeout.run.costUsd, undefined);
  assert.match(cards.get('c-timeout').notes, /unknown/i);
  assert.doesNotMatch(cards.get('c-timeout').notes, /\$0\.00/);
  assert.match(cards.get('c-timeout').brief, /unknown/i);
  assert.doesNotMatch(cards.get('c-timeout').brief, /\$0\.00/);
  assert.equal(logs.find((e) => e.cardId === 'c-timeout')?.costUsd, undefined);
  const formattedTimeout = formatCreditsCardStatus(resTimeout.run);
  assert.match(formattedTimeout, /unknown/i);
  assert.doesNotMatch(formattedTimeout, /\$0\.00/);

  // Runner emitted a CREDITS_USAGE error trailer without cost_usd
  const resNoCost = await makeRunner('CREDITS_USAGE {"route":"agent-sdk-card-runner","error":"sdk_crash"}').run({ cardId: 'c-nocost', cwd: scratch });
  assert.equal(resNoCost.ok, false);
  assert.equal(resNoCost.run.costUsd, undefined);
  assert.match(cards.get('c-nocost').notes, /unknown/i);
  assert.doesNotMatch(cards.get('c-nocost').notes, /\$0\.00/);
});

// Card log5vs: the runner's note goes through the one notes policy, so a card whose notes are a list keeps them.
test('CreditsCardRunner keeps list notes: the run note joins the list instead of failing or flattening it', async (t) => {
  const { CreditsCardRunner } = loadTs('src/main/creditsCardRunner.ts');
  const tmp = makeTempDir(t);
  const scratch = path.join(tmp, 'scratch');
  fs.mkdirSync(scratch, { recursive: true });
  const cards = new Map([['c-list', { id: 'c-list', status: 'todo', title: 'List notes', description: 'D', notes: ['first', 'second'] }]]);
  const runner = new CreditsCardRunner({
    getCard: (id) => cards.get(id) ?? null,
    patchCard: (id, patch) => { cards.set(id, { ...cards.get(id), ...patch }); return true; },
    hasKey: () => true,
    allowedRoots: () => [scratch],
    mergeTargets: () => [],
    runnerScript: () => RUNNER_SCRIPT,
    sdkDir: () => tmp,
    scratchRoot: () => scratch,
    runCamp: async () => ({ ok: true, stdout: 'CREDITS_USAGE {"route":"agent-sdk-card-runner","cost_usd":0.05,"num_turns":2}' }),
    log: () => {},
    notifyBoss: () => {}
  });
  const res = await runner.run({ cardId: 'c-list', cwd: scratch });
  assert.equal(res.ok, true, res.error);
  const notes = cards.get('c-list').notes;
  assert.ok(Array.isArray(notes), JSON.stringify(notes));
  assert.deepEqual(notes.slice(0, 2), ['first', 'second']);
  assert.match(notes.at(-1), /awaiting boss review/i);
  assert.equal(cards.get('c-list').status, 'blocked');
});
