'use strict';

/**
 * Restart stage 1b (card task-20261208164246-2418): at boot, an agent whose resume record
 * still matches its doing card continues the same conversation with one prompt line; a miss
 * falls back to a fresh session plus handoff.md; every record logs one restart-resume row,
 * and the first resumed turn's cache split is logged from the cost ledger.
 * Engines: claude, codex and antigravity resume; any other engine falls back.
 * The record format is stage 1a's (card task-20261208164242-2417, src/main/restartResume.ts).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

// Times render in the default zone (America/Chicago) unless a config names another.
delete process.env.CAMP_CONFIG_PATH;

// Stage 1a (card 2417) owns src/main/restartResume.ts: the file format and readRestartResume.
const rr = () => loadTs('src/main/bootResume.ts');
const bossBoot = () => loadTs('src/shared/bossBoot.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const SHA = 'c6ff356ce40512579432e28d15e9a2c7f3993831';
const AT = Date.UTC(2026, 11, 8, 22, 42); // 16:42 CST
const SID = '0b6f4c1e-2f61-4f0a-9d36-6b1f4f1b9a11';
const rec = (over = {}) => ({
  agentId: 'w1', isBoss: false, engine: 'claude', sessionId: SID, resumable: true, cardId: 'c1', step: 2, cwd: '/work/w1',
  model: 'claude-opus-5-5', openTool: { name: 'Bash', startedAt: '2026-12-08T22:40:00.000Z', openMs: 60_000 }, ...over
});
const bossRec = (over = {}) => rec({ agentId: 'god', isBoss: true, cardId: null, step: null, ...over });
const resumeFile = (agents) => ({ version: 1, writtenAt: '2026-12-08T22:41:00.000Z', restartToken: null, fromSha: 'b'.repeat(40), toSha: SHA, agents });

function tmp(t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), tag));
  t.after(() => rmTree(dir));
  return dir;
}

// ── the one prompt line ──────────────────────────────────────────────────────

test('the resume line names the build, the CST time, the cut tool and the card', () => {
  const { resumePromptLine } = rr();
  assert.equal(resumePromptLine({ sha: SHA, atMs: AT, cutTool: 'Bash', card: 'task-1' }),
    'Camp restarted onto c6ff356ce at 16:42 CST. If your last tool call (Bash) was cut off, check its effect before repeating it, then continue card task-1.');
  assert.equal(resumePromptLine({ sha: SHA, atMs: AT, cutTool: null, card: 'task-1' }),
    'Camp restarted onto c6ff356ce at 16:42 CST. Continue card task-1.');
});

test('the Boss resume line has no card', () => {
  const { resumePromptLine } = rr();
  assert.equal(resumePromptLine({ sha: SHA, atMs: AT, cutTool: 'REPL', card: null }),
    'Camp restarted onto c6ff356ce at 16:42 CST. If your last tool call (REPL) was cut off, check its effect before repeating it, then continue where you left off.');
  assert.equal(resumePromptLine({ sha: SHA, atMs: AT, cutTool: null, card: null }),
    'Camp restarted onto c6ff356ce at 16:42 CST. Continue where you left off.');
});

// ── the decision per record ─────────────────────────────────────────────────

test('a record resumes only while its card is still the agent\'s doing card, on the same engine, with its transcript', () => {
  const { decideResume } = rr();
  const ok = { record: rec(), provider: 'claude', doingCards: ['c1'], transcriptFound: true };
  assert.deepEqual(decideResume(ok), { resume: true });
  assert.deepEqual(decideResume({ ...ok, doingCards: ['c2'] }), { resume: false, miss: 'card-not-doing' });
  assert.deepEqual(decideResume({ ...ok, record: rec({ cardId: null }) }), { resume: false, miss: 'card-not-doing' }, 'a worker with no doing card at the restart starts fresh');
  assert.deepEqual(decideResume({ ...ok, provider: 'codex' }), { resume: false, miss: 'engine-changed' });
  assert.deepEqual(decideResume({ ...ok, record: rec({ sessionId: null, resumable: false, why: 'no session id' }) }), { resume: false, miss: 'no-session' });
  assert.deepEqual(decideResume({ ...ok, record: rec({ resumable: false, why: 'engine cannot resume' }) }), { resume: false, miss: 'engine-unsupported' }, 'stage 1a already ruled it out');
  assert.deepEqual(decideResume({ ...ok, transcriptFound: false }), { resume: false, miss: 'no-transcript' });
  assert.deepEqual(decideResume({ ...ok, transcriptFound: null }), { resume: false, miss: 'engine-unsupported' }, 'an engine Camp cannot check falls back');
});

test('the Boss resumes with no card', () => {
  const { decideResume } = rr();
  const boss = bossRec();
  assert.deepEqual(decideResume({ record: boss, provider: 'claude', doingCards: [], transcriptFound: true }), { resume: true });
  assert.deepEqual(decideResume({ record: boss, provider: 'codex', doingCards: [], transcriptFound: true }), { resume: false, miss: 'engine-changed' });
});

// ── per engine: is the conversation still on disk ──────────────────────────

test('claude: the transcript is found in any Claude project folder', (t) => {
  const { transcriptFound } = rr();
  const home = tmp(t, 'md-rr-claude-');
  const roots = { home, hiveRoot: path.join(home, 'hive') };
  assert.equal(transcriptFound('claude', SID, roots), false);
  fs.mkdirSync(path.join(home, '.claude', 'projects', '-elsewhere'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'projects', '-elsewhere', SID + '.jsonl'), '{}\n');
  assert.equal(transcriptFound('claude', SID, roots), true);
  assert.equal(transcriptFound('claude', '../' + SID, roots), false, 'an id is never a path');
});

test('codex: the rollout is found in any agent CODEX_HOME', (t) => {
  const { transcriptFound } = rr();
  const home = tmp(t, 'md-rr-codex-');
  const roots = { home, hiveRoot: path.join(home, 'hive') };
  assert.equal(transcriptFound('codex', SID, roots), false);
  const day = path.join(roots.hiveRoot, 'agents', 'cx', '.codex', 'sessions', '2026', '12', '08');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, 'rollout-2026-12-08T10-00-00-' + SID + '.jsonl'), '{}\n');
  assert.equal(transcriptFound('codex', SID, roots), true);
  assert.equal(transcriptFound('codex', 'ffffffff-0000-0000-0000-000000000000', roots), false);
});

test('antigravity: the conversation database is found', (t) => {
  const { transcriptFound } = rr();
  const home = tmp(t, 'md-rr-agy-');
  const roots = { home, hiveRoot: path.join(home, 'hive') };
  assert.equal(transcriptFound('antigravity', SID, roots), false);
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, SID + '.db'), '');
  assert.equal(transcriptFound('antigravity', SID, roots), true);
});

test('any other engine cannot be checked, so it falls back', (t) => {
  const { transcriptFound } = rr();
  const home = tmp(t, 'md-rr-other-');
  for (const engine of ['opencode', 'crush', 'pi', 'qwen', 'grok']) {
    assert.equal(transcriptFound(engine, SID, { home, hiveRoot: path.join(home, 'hive') }), null, engine);
  }
});

// ── the log rows ────────────────────────────────────────────────────────────

test('one restart-resume row: ok, fallback, engine, the cut tool and its age at the restart', () => {
  const { restartResumeRow } = rr();
  assert.deepEqual(restartResumeRow({ record: rec(), ok: false, miss: 'no-transcript', sha: SHA }), {
    kind: 'restart-resume', agentId: 'w1', ok: false, fallback: 'no-transcript', engine: 'claude', sessionId: SID,
    card: 'c1', cutTool: 'Bash', cutToolAgeSec: 60, sha: SHA
  });
  const quiet = restartResumeRow({ record: rec({ openTool: null }), ok: true, miss: null, sha: SHA });
  assert.equal(quiet.ok, true);
  assert.equal(quiet.fallback, null);
  assert.equal(quiet.cutTool, null);
  assert.equal(quiet.cutToolAgeSec, null);
});

test('the first resumed turn\'s cache split is the ledger delta across the restart', () => {
  const { firstTurnCache } = rr();
  const row = (session_id, ts, cache_read, cache_creation, input = 0, output = 0) => ({ agent_id: 'w1', session_id, ts, cache_read, cache_creation, input, output });
  const rows = [
    row(SID, 100, 1_000, 500, 10, 20),
    row('other', 150, 9, 9),
    row(SID, 300, 91_000, 700, 12, 50),
    row(SID, 400, 99_000, 800, 13, 60)
  ];
  assert.deepEqual(firstTurnCache(rows, SID, 200), { ts: 300, cache_read: 90_000, cache_creation: 200, input: 2, output: 30 });
  assert.equal(firstTurnCache(rows, SID, 500), null, 'no turn since the restart yet');
  assert.deepEqual(firstTurnCache(rows, SID, 50), { ts: 100, cache_read: 1_000, cache_creation: 500, input: 10, output: 20 }, 'no row before: the first row is the turn');
  const reset = [row(SID, 100, 50_000, 500), row(SID, 300, 4_000, 300)];
  assert.deepEqual(firstTurnCache(reset, SID, 200), { ts: 300, cache_read: 4_000, cache_creation: 300, input: 0, output: 0 }, 'a total that went down restarted its count');
});

test('a spawn result keeps the kickoff for a boot resume only', () => {
  const { resultKickoff } = rr();
  assert.equal(resultKickoff({ kickoff: 'k', didResume: false, bootResumed: false }), 'k');
  assert.equal(resultKickoff({ kickoff: 'k', didResume: true, bootResumed: false }), undefined, 'a plain resume is not re-oriented');
  assert.equal(resultKickoff({ kickoff: 'k', didResume: true, bootResumed: true }), 'k');
  assert.equal(resultKickoff({ kickoff: undefined, didResume: true, bootResumed: true }), undefined);
});

// ── the boot ledger ─────────────────────────────────────────────────────────

function bootRig(t, agents, opts = {}) {
  const { BootResume } = rr();
  const root = tmp(t, 'md-rr-boot-');
  fs.writeFileSync(path.join(root, 'restart-resume.json'), JSON.stringify(resumeFile(agents)));
  const logs = [];
  const handoffs = [];
  const timers = [];
  let ledger = opts.ledger ?? [];
  const deps = {
    root, sha: SHA, now: () => AT,
    log: (row) => logs.push(row),
    transcriptFound: (_engine, sid) => sid !== 'gone',
    ensureHandoff: async (agentId) => { handoffs.push(agentId); },
    readLedger: () => ledger,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {}
  };
  const br = new BootResume(deps);
  return { br, root, logs, handoffs, timers, setLedger: (l) => { ledger = l; }, deps, BootResume };
}

test('boot reads the record once and consumes the file, so a second boot never replays it', (t) => {
  const { RESTART_RESUME_CONSUMED } = rr();
  const { br, root, deps, BootResume } = bootRig(t, [rec(), rec({ agentId: 'w2' })]);
  assert.equal(br.load(), 2);
  assert.equal(fs.existsSync(path.join(root, 'restart-resume.json')), false);
  assert.equal(fs.existsSync(path.join(root, RESTART_RESUME_CONSUMED)), true);
  assert.equal(new BootResume(deps).load(), 0);
  assert.equal(br.pending('w1').sessionId, SID);
  assert.equal(br.pending('nobody'), null);
});

test('take resumes a matching worker once, with the one line, and logs an ok row', async (t) => {
  const { br, logs, handoffs } = bootRig(t, [rec()]);
  br.load();
  const got = await br.take('w1', { provider: 'claude', doingCards: ['c1'] });
  assert.equal(got.resume, true);
  assert.equal(got.sessionId, SID);
  assert.equal(got.prompt, 'Camp restarted onto c6ff356ce at 16:42 CST. If your last tool call (Bash) was cut off, check its effect before repeating it, then continue card c1.');
  const rows = logs.filter((r) => r.kind === 'restart-resume');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ok, true);
  assert.equal(rows[0].fallback, null);
  assert.deepEqual(handoffs, []);
  assert.equal(br.pending('w1'), null, 'taken');
  assert.equal(await br.take('w1', { provider: 'claude', doingCards: ['c1'] }), null, 'the next spawn of the same agent is an ordinary one');
  assert.equal(logs.filter((r) => r.kind === 'restart-resume').length, 1);
});

test('a session the engine cannot attach falls back before the start prompt is built, with one row and a handoff', async (t) => {
  const { br, logs, handoffs } = bootRig(t, [rec(), rec({ agentId: 'w3', cardId: 'c3' })]);
  br.load();
  const asked = [];
  const attachable = (sid) => { asked.push(sid); return false; };
  assert.deepEqual(await br.take('w1', { provider: 'claude', doingCards: ['c1'], attachable }), { resume: false, miss: 'engine-attach' });
  assert.deepEqual(asked, [SID], 'asked about the recorded session');
  assert.deepEqual(await br.take('w3', { provider: 'claude', doingCards: ['c9'], attachable }), { resume: false, miss: 'card-not-doing' });
  assert.deepEqual(asked, [SID], 'not asked once the record already misses');
  assert.deepEqual(handoffs, ['w1', 'w3'], 'the fresh session gets a handoff.md');
  assert.deepEqual(logs.filter((r) => r.kind === 'restart-resume').map((r) => [r.agentId, r.ok, r.fallback]),
    [['w1', false, 'engine-attach'], ['w3', false, 'card-not-doing']]);
  assert.equal(br.pending('w1'), null);
});

test('main probes the engine attach before ensureAgent, the same way each engine branch attaches', () => {
  const index = indexSource();
  const spawn = body(index, 'async function spawnAgentProcess(');
  const take = spawn.slice(spawn.indexOf('bootResume.take('), spawn.indexOf('hive.ensureAgent('));
  assert.match(take, /attachable/, 'take() is given the attach probe');
  const probe = body(index, 'function bootAttachable(');
  assert.match(probe, /seedSessionTranscript\(/, 'claude: the transcript seed');
  assert.match(probe, /resumeFlag/, 'flag engines');
  assert.match(probe, /findCodexHomeForSession\(/, 'codex: an agent home owns the session');
});

test('a miss falls back to a fresh session with a handoff and logs why', async (t) => {
  const { br, logs, handoffs } = bootRig(t, [rec({ agentId: 'w2', sessionId: 'gone' }), rec({ agentId: 'w3', cardId: 'c3' })]);
  br.load();
  assert.deepEqual(await br.take('w2', { provider: 'claude', doingCards: ['c1'] }), { resume: false, miss: 'no-transcript' });
  assert.deepEqual(await br.take('w3', { provider: 'claude', doingCards: ['c9'] }), { resume: false, miss: 'card-not-doing' });
  assert.deepEqual(handoffs, ['w2', 'w3'], 'the fresh session gets a handoff.md');
  assert.deepEqual(logs.filter((r) => r.kind === 'restart-resume').map((r) => [r.agentId, r.ok, r.fallback]),
    [['w2', false, 'no-transcript'], ['w3', false, 'card-not-doing']]);
});

test('an agent with no record spawns as today and logs nothing', async (t) => {
  const { br, logs } = bootRig(t, [rec()]);
  br.load();
  assert.equal(await br.take('w9', { provider: 'claude', doingCards: ['c1'] }), null);
  assert.deepEqual(logs, []);
});

test('the Boss resumes the same way, per engine', async (t) => {
  for (const engine of ['claude', 'codex', 'antigravity']) {
    const { br, logs } = bootRig(t, [bossRec({ engine, openTool: null })]);
    br.load();
    const got = await br.take('god', { provider: engine, doingCards: [] });
    assert.equal(got.resume, true, engine);
    assert.equal(got.prompt, 'Camp restarted onto c6ff356ce at 16:42 CST. Continue where you left off.');
    assert.equal(logs[0].engine, engine);
  }
});

test('records nobody spawned before the window closes log not-woken', async (t) => {
  const { RESUME_RECORD_TTL_MS } = rr();
  const { br, logs, timers } = bootRig(t, [rec(), rec({ agentId: 'w2' })]);
  br.load();
  assert.equal(timers.length, 1, 'one timer for the boot, not a poll');
  assert.equal(timers[0].ms, RESUME_RECORD_TTL_MS);
  await br.take('w1', { provider: 'claude', doingCards: ['c1'] });
  timers[0].fn();
  const rows = logs.filter((r) => r.kind === 'restart-resume');
  assert.deepEqual(rows.map((r) => [r.agentId, r.ok, r.fallback]), [['w1', true, null], ['w2', false, 'not-woken']]);
  assert.equal(br.pending('w2'), null, 'an expired record never resumes a later wake');
});

test('a resumed launch that exits before any hook event falls back and logs engine-exit', async (t) => {
  const { br, logs, handoffs } = bootRig(t, [rec(), rec({ agentId: 'w2' })]);
  br.load();
  await br.take('w1', { provider: 'claude', doingCards: ['c1'] });
  await br.take('w2', { provider: 'claude', doingCards: ['c1'] });
  br.launched('w1');
  br.launched('w2');
  br.noteHookEvent('w2');
  await br.noteExit('w1');
  await br.noteExit('w2');
  const rows = logs.filter((r) => r.kind === 'restart-resume');
  assert.deepEqual(rows.map((r) => [r.agentId, r.ok, r.fallback]), [['w1', true, null], ['w2', true, null], ['w1', false, 'engine-exit']]);
  assert.deepEqual(handoffs, ['w1'], 'the next wake starts fresh from a handoff');
});

test('the first ledger row after a resumed launch logs its cache split once', async (t) => {
  const before = { agent_id: 'w1', session_id: SID, ts: AT - 60_000, cache_read: 10_000, cache_creation: 1_000, input: 5, output: 5 };
  const { br, logs, setLedger } = bootRig(t, [rec()], { ledger: [before] });
  br.load();
  await br.take('w1', { provider: 'claude', doingCards: ['c1'] });
  br.launched('w1');
  const first = { agent_id: 'w1', session_id: SID, ts: AT + 5_000, cache_read: 130_000, cache_creation: 1_400, input: 7, output: 40 };
  setLedger([before, first]);
  br.noteCostRow(first);
  const second = { ...first, ts: AT + 35_000, cache_read: 260_000 };
  setLedger([before, first, second]);
  br.noteCostRow(second);
  const cost = logs.filter((r) => r.kind === 'restart-resume-cost');
  assert.equal(cost.length, 1);
  assert.deepEqual(cost[0], { kind: 'restart-resume-cost', agentId: 'w1', sessionId: SID, engine: 'claude', cache_read: 120_000, cache_creation: 400, input: 2, output: 35 });
});

// ── the start prompt of a resumed spawn ─────────────────────────────────────

const LINE = 'Camp restarted onto c6ff356ce at 16:42 CST. Continue card c1.';

async function hiveRig(t, agentId) {
  const home = tmp(t, 'md-rr-hive-');
  const hive = new HiveManager(() => home);
  hive.ensureHive();
  const root = path.join(home, 'hive');
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'Studio', repo: null }]));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [
    { id: 'c1', title: 'Doing card', status: 'doing', assignee: agentId, project: 'Studio', description: 'Do the thing' }
  ] }));
  fs.mkdirSync(path.join(root, 'agents', agentId), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', agentId, 'handoff.md'), '# Handoff\nstale note\n');
  t.after(() => hive.flushCommits());
  return { hive, home, root };
}

test('claude: a resumed spawn is typed its seat then the resume line, and its handoff is consumed', async (t) => {
  const { hive, home, root } = await hiveRig(t, 'kl');
  const kl = await hive.ensureAgent({ id: 'kl', name: 'Kl', provider: 'claude', cwd: home }, { resumePrompt: LINE });
  assert.ok(kl.kickoff.endsWith(`\n\n${LINE}`), 'the resume line comes last');
  assert.ok(kl.kickoff.startsWith('You are "Kl" (kl)'), 'the seat is typed at the top');
  assert.ok(kl.args.includes('--append-system-prompt'), 'the session keeps its rules');
  assert.equal(fs.existsSync(path.join(root, 'agents', 'kl', 'handoff.md')), false, 'a stale handoff never reaches a later fresh start');
});

test('codex: a resumed spawn carries only the resume line as its prompt', async (t) => {
  const { hive, home } = await hiveRig(t, 'cx');
  const cx = await hive.ensureAgent({ id: 'cx', name: 'Cx', provider: 'codex', cwd: home }, { resumePrompt: LINE });
  assert.equal(cx.args[cx.args.length - 1], LINE);
  assert.equal(cx.args.filter((a) => /Task .c1.|HIVE PROTOCOL/.test(a)).length, 0);
});

test('antigravity: a resumed spawn carries only the resume line as its prompt', async (t) => {
  const { hive, home } = await hiveRig(t, 'ag');
  const ag = await hive.ensureAgent({ id: 'ag', name: 'Ag', provider: 'antigravity', cwd: home }, { resumePrompt: LINE });
  assert.equal(ag.args[ag.args.indexOf('-i') + 1], LINE);
  assert.equal(ag.args.filter((a) => /HIVE PROTOCOL/.test(a)).length, 0);
});

test('the Boss: a resumed spawn is typed the resume line, not the boot prompt', async (t) => {
  const { hive, home } = await hiveRig(t, 'god');
  const god = await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true }, { resumePrompt: LINE });
  assert.equal(god.kickoff, LINE);
});

test('the Boss boot types the resume line on a resumed spawn and the orientation on a fresh one', () => {
  const { bossBootPrompts } = bossBoot();
  const INIT = 'orient';
  assert.deepEqual(bossBootPrompts({ resumed: true, kickoff: LINE, initialPrompt: INIT }), [LINE]);
  assert.deepEqual(bossBootPrompts({ resumed: true, initialPrompt: INIT }), [], 'a plain resume is not re-oriented');
  assert.deepEqual(bossBootPrompts({ resumed: false, kickoff: 'k', seedPrompt: 's', initialPrompt: INIT }), ['s', 'k']);
  assert.deepEqual(bossBootPrompts({ resumed: false, initialPrompt: INIT }), [INIT]);
  assert.deepEqual(bossBootPrompts({ resumed: false, startDelivered: true, initialPrompt: INIT }), []);
});

// ── wiring in main and the renderer ─────────────────────────────────────────

const src = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
function body(text, header) {
  const i = text.indexOf(header);
  assert.notEqual(i, -1, 'missing: ' + header);
  const next = text.slice(i + header.length).search(/\n(async )?function |\nipcMain\.handle\(/);
  return next === -1 ? text.slice(i) : text.slice(i, i + header.length + next);
}

test('main loads the record at boot and decides before the start prompt is built', () => {
  const index = indexSource();
  assert.match(body(index, 'function bootstrapHiveServices('), /bootResume\.load\(/);
  const spawn = body(index, 'async function spawnAgentProcess(');
  const take = spawn.indexOf('bootResume.take(');
  assert.notEqual(take, -1, 'the spawn door asks the boot ledger');
  assert.ok(take < spawn.indexOf('hive.ensureAgent('), 'decided before ensureAgent consumes the handoff');
  assert.match(spawn, /resumePrompt/);
  assert.match(spawn, /resultKickoff\(/);
  assert.match(spawn, /bootResume\.launched\(/);
});

test('main keeps a pending agent on its recorded engine and feeds exits, hooks and ledger rows to the boot ledger', () => {
  const index = indexSource();
  assert.match(body(index, "ipcMain.handle('engine:chooseForAgent'"), /bootResume\.pending\(/);
  assert.match(index, /bootResume\.noteExit\(/);
  assert.match(index, /bootResume\.noteHookEvent\(/);
  assert.match(index, /bootResume\.noteCostRow\(/);
});

test('the renderer Boss boot uses bossBootPrompts', () => {
  assert.match(src('src/renderer/src/hooks/useHive.ts'), /bossBootPrompts\(/);
});
