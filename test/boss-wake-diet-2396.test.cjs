'use strict';
// Card task-20261208093802-2396: wake the Boss only for mail that needs its judgment.
// FYI notices go to a digest the Boss reads in its next real inbox nudge; the harness
// handles the mechanical types itself; the Boss's own task edits are validated in-turn.
// Table: hive/research/boss-wake-diet/classification.md.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { inboxNudgeText, isClosingNudge, nudgeForWakeMode } = loadTs('src/shared/hiveNudge.ts');
const { noProgressMail } = loadTs('src/main/quotaWatch.ts');
const { CreditsLedger } = loadTs('src/main/creditsLedger.ts');
const { recordCampRestartStartup } = loadTs('src/main/campRestart.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { runOpsStandup, standupProblems, standupSweepDeps } = loadTs('src/main/standupGate.ts');

const HEAD = 'f'.repeat(40);
const TOKENS = { net: 'lower', adds: 'none', removes: 'a Boss close turn', payer: 'boss', reason: 'no close turn' };
const COVERAGE = [{ step: 1, evidence: 'abc1234 test t1' }];
const card = (extra = {}) => ({ id: 'c1', title: 'c1', status: 'doing', assignee: 'w1', dependsOn: [], project: 'PokeCamp', kind: 'code', steps: [{ title: 'work', kind: 'code' }], tokens: TOKENS, coverage: COVERAGE, createdAt: '2026-12-07T00:00:00Z', ...extra });

async function floor(t, cards = [], bossId = 'god') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-wake-diet-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: bossId, name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  if (cards.length) hive.writeTasks(cards);
  const agentDir = (id) => path.join(home, 'hive', 'agents', id);
  const filed = (id) => { const d = path.join(agentDir(id), 'inbox', '.done'); return fs.existsSync(d) ? fs.readdirSync(d).map((f) => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'))) : []; };
  const outbox = (id, name, msg) => { const d = path.join(agentDir(id), 'outbox'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, name), JSON.stringify(msg)); };
  const log = (kind) => hive.logTail(1000).filter((e) => e.kind === kind);
  return { home, hive, agentDir, filed, outbox, log };
}

// ---- 1. The digest: FYI mail never lands in the Boss inbox and rides the next real nudge ----

test('a harness FYI marked digest writes no Boss inbox file, one digest line, and files the full message', async (t) => {
  const { hive, filed, log } = await floor(t);
  const msg = hive.send({ to: 'boss', act: 'inform', subject: 'Camp restarted', body: 'Build aaaaaaaa -> bbbbbbbb.', digest: true }, 'harness');
  assert.equal(hive.inbox('god').length, 0, 'no inbox file, so no nudge and no ack');
  const lines = hive.bossDigest();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /Camp restarted/);
  assert.match(lines[0], /aaaaaaaa -> bbbbbbbb/);
  assert.ok(filed('god').some((m) => m.id === msg.id && m.digest === true), 'the full message is kept in inbox/.done for the record');
  const row = log('message').find((e) => e.id === msg.id);
  assert.deepEqual(row.delivered, ['god']);
  assert.equal(row.digest, true, 'a re-measure can count digest mail from the log');
});

test('a worker cannot mark its own mail digest: its request still lands in the Boss inbox', async (t) => {
  const { hive, outbox } = await floor(t);
  outbox('w1', 'q.json', { to: 'boss', act: 'request', subject: 'need a decision', body: 'which way?', digest: true });
  await hive.routeOnce();
  const got = hive.inbox('god');
  assert.equal(got.length, 1);
  assert.equal(got[0].digest, undefined);
  assert.deepEqual(hive.bossDigest(), []);
});

test('takeBossDigest hands the pending lines over once and empties the digest', async (t) => {
  const { hive } = await floor(t);
  hive.send({ to: 'boss', act: 'inform', subject: 'restart-agent: w1 restarted', body: 'Fresh session started on its card.', digest: true }, 'harness');
  hive.send({ to: 'boss', act: 'inform', subject: 'promo credit reserve refused a spend', body: 'kept for merge reviews', digest: true }, 'credits-ledger');
  const taken = hive.takeBossDigest();
  assert.equal(taken.length, 2);
  assert.match(taken[0], /restart-agent: w1 restarted/);
  assert.match(taken[1], /promo credit reserve refused/);
  assert.deepEqual(hive.takeBossDigest(), [], 'a line is shown in one nudge only');
  assert.deepEqual(hive.bossDigest(), []);
});

test('review r1: the nudge peeks at the digest and takes only the lines it typed, after delivery', async (t) => {
  const { hive } = await floor(t);
  hive.send({ to: 'boss', act: 'inform', subject: 'first FYI', body: 'one', digest: true }, 'harness');
  const shown = hive.bossDigest();
  assert.equal(shown.length, 1, 'peeking takes nothing');
  assert.deepEqual(hive.bossDigest(), shown, 'a second peek sees the same lines');
  hive.send({ to: 'boss', act: 'inform', subject: 'second FYI', body: 'two', digest: true }, 'harness');
  assert.deepEqual(hive.takeBossDigest([]), [], 'a nudge that typed no lines takes none');
  assert.equal(hive.bossDigest().length, 2, 'an undelivered nudge loses nothing');
  assert.deepEqual(hive.takeBossDigest(shown), shown, 'a delivered nudge takes what it typed');
  const left = hive.bossDigest();
  assert.equal(left.length, 1);
  assert.match(left[0], /second FYI/, 'a line filed after the peek waits for the next nudge');
});

test('review r1: a digest line quoting the wrap-up marker does not turn a normal Boss nudge into a closing one', () => {
  const line = '12:00 CST harness: Wrap-up (WRAP UP is in progress. collect acks)';
  const text = inboxNudgeText(['m1'], 'boss', false, [line]);
  assert.equal(isClosingNudge(text), false);
  assert.equal(nudgeForWakeMode(text, 'normal', ['m1'], 'boss'), text, 'the typed nudge keeps its FYI lines');
  assert.ok(isClosingNudge(inboxNudgeText(['m1'], 'boss', true, [line])), 'a real closing nudge is still one');
});

test('the Boss inbox nudge carries the digest lines, capped, and a worker nudge never does', () => {
  const two = inboxNudgeText(['m1'], 'boss', false, ['Camp restarted: Build a -> b.', 'w1 restarted']);
  assert.match(two, /Camp restarted: Build a -> b\./);
  assert.match(two, /w1 restarted/);
  assert.match(two, /FYI/i, 'the lines are marked as needing no action or ack');
  const many = Array.from({ length: 45 }, (_, i) => 'line ' + i);
  const capped = inboxNudgeText(['m1'], 'boss', false, many);
  assert.doesNotMatch(capped, /\bline 0\b/, 'not every line is typed into the prompt: the oldest go first');
  assert.match(capped, /line 44/, 'the newest lines are kept');
  assert.match(capped, /\d+ more/, 'the overflow is counted, not dropped silently');
  assert.doesNotMatch(inboxNudgeText(['m1'], 'worker', false, ['Camp restarted']), /Camp restarted/);
  assert.equal(inboxNudgeText(['m1'], 'boss', false, []), inboxNudgeText(['m1'], 'boss'), 'no digest, no change to the nudge');
});

// ---- 2. Harness-handled: done reports on cards the harness already closed ----

test('a worker done on a card the harness already closed is a digest line, not a Boss wake', async (t) => {
  const { hive } = await floor(t, [card({ status: 'done', result: 'Closed by the harness from the worker\'s paperwork, no Boss turn.' })]);
  hive.send({ to: 'boss', act: 'done', cardId: 'c1', subject: 'c1 done', body: 'merged' }, 'w1');
  assert.equal(hive.inbox('god').length, 0);
  assert.ok(hive.bossDigest().some((l) => /c1 done/.test(l)));
});

test('a worker done on a merged card whose close waits on the worker\'s own paperwork is a digest line', async (t) => {
  const { hive } = await floor(t, [card({ coverage: undefined, merges: [{ sha: HEAD, repo: '/r', target: 'lime/local' }] })]);
  hive.send({ to: 'boss', act: 'done', cardId: 'c1', subject: 'c1 done', body: 'merged' }, 'w1');
  assert.equal(hive.inbox('god').length, 0, 'Camp mailed the worker for its coverage; the Boss has nothing to do');
  assert.ok(hive.bossDigest().some((l) => /c1 done/.test(l)));
});

test('a done on an open card, or one asking the Boss a question, still wakes the Boss', async (t) => {
  const { hive } = await floor(t, [card(), card({ id: 'c2', status: 'done' })]);
  hive.send({ to: 'boss', act: 'done', cardId: 'c1', subject: 'c1 done', body: 'ready for merge' }, 'w1');
  hive.send({ to: 'boss', act: 'done', cardId: 'c2', subject: 'c2 done', body: 'which slice?', needsBossDecision: { q: 'merge the slice?' } }, 'w1');
  const subjects = hive.inbox('god').map((m) => m.subject).sort();
  assert.deepEqual(subjects, ['c1 done', 'c2 done']);
  assert.deepEqual(hive.bossDigest(), []);
});

// ---- 3. FYI senders mark their notices digest ----

test('auto-merged with the close waiting on the worker\'s paperwork: a digest that does not tell the Boss to close it (card 2189)', async (t) => {
  const { hive } = await floor(t, [card({ coverage: undefined })]);
  const sent = [];
  const real = hive.send.bind(hive);
  hive.send = (m, from) => { sent.push({ ...m, from }); return real(m, from); };
  hive.recordAutoMergeSuccess('w1', 'god', { repo: '/r', branch: 'w1/x', head: HEAD, target: 'lime/local', cardId: 'c1' }, false);
  const boss = sent.filter((m) => m.to === 'god' || m.to === 'boss');
  assert.equal(boss.length, 1);
  assert.equal(boss[0].digest, true);
  assert.doesNotMatch(boss[0].body, /until you close it/);
  assert.match(boss[0].body, /worker|paperwork/i, 'it says who closes the card');
  assert.equal(hive.inbox('god').length, 0);
});

test('auto-merged with the close left to the Boss stays in the inbox and says the Boss closes it', async (t) => {
  const { hive } = await floor(t, [card({ merges: [{ sha: HEAD, repo: '/r' }] })]);
  hive.reviewFindingIdsOf = () => ['abc#1'];
  hive.recordAutoMergeSuccess('w1', 'god', { repo: '/r', branch: 'w1/x', head: HEAD, target: 'lime/local', cardId: 'c1' }, false);
  const got = hive.inbox('god').filter((m) => /auto-merged/.test(m.subject));
  assert.equal(got.length, 1);
  assert.equal(got[0].digest, undefined);
  assert.match(got[0].body, /you close it|Boss/);
});

test('a worker stall notice is a digest line (the stall ladder acts); the Boss\'s own stall mail is unchanged and still wakes it (its repeat gate lives in index.ts)', () => {
  const worker = noProgressMail({ id: 'w1', name: 'Worker' }, { reason: 'no model activity', quotaBlocked: false, switchPending: false });
  assert.equal(worker.digest, true);
  assert.equal(worker.wake, undefined);
  const boss = noProgressMail({ id: 'god', name: 'Boss', isGod: true }, { reason: 'no model activity', quotaBlocked: false, switchPending: false });
  assert.equal(boss.wake, true);
  assert.equal(boss.digest, undefined);
});

test('the credits reserve refusal notice is a digest line', () => {
  const boss = [];
  const l = new CreditsLedger({ load: () => null, save: () => {}, usageRows: () => [], now: () => Date.parse('2026-12-08T00:00:00Z'), reservedFor: () => 'merge-review', notifyBoss: (subject, body, opts) => boss.push({ subject, body, opts }) });
  assert.ok(l.reserveRefusal('sdk-wake'));
  assert.equal(boss.length, 1);
  assert.equal(boss[0].opts && boss[0].opts.digest, true);
});

test('the Camp restarted build notice is a digest line', () => {
  const mail = [];
  recordCampRestartStartup({
    appStart: { kind: 'app-start' }, sha: 'b'.repeat(40), restart: { token: 'tok', oldSha: 'a'.repeat(40) },
    log: () => {}, mailBoss: (subject, body, opts) => mail.push({ subject, body, opts })
  });
  assert.equal(mail.length, 1);
  assert.equal(mail[0].opts && mail[0].opts.digest, true);
});

test('restart-agent: a success the tool already got by receipt mails nothing; without a receipt it is a digest line; a refusal stays in the inbox', async (t) => {
  const { hive, outbox } = await floor(t);
  hive.setRestartAgentHook(async () => ({ ok: true }));
  outbox('god', 'r1.json', { to: 'harness', act: 'restart-agent', receiptId: 'edit-r1', body: { agentId: 'w1', reason: 'stuck' } });
  await hive.routeOnce();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(hive.inbox('god').length, 0, 'the restart_agent tool reported it from its receipt');
  assert.deepEqual(hive.bossDigest(), []);
  outbox('god', 'r2.json', { to: 'harness', act: 'restart-agent', body: { agentId: 'w1', reason: 'stuck again' } });
  await hive.routeOnce();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(hive.inbox('god').length, 0);
  assert.ok(hive.bossDigest().some((l) => /w1 restarted/.test(l)));
  hive.setRestartAgentHook(async () => ({ ok: false, error: 'w1 was active 5s ago' }));
  outbox('god', 'r3.json', { to: 'harness', act: 'restart-agent', body: { agentId: 'w1', reason: 'stuck' } });
  await hive.routeOnce();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(hive.inbox('god').some((m) => /refused/.test(m.subject)), 'a refusal needs the Boss');
});

const srcOf = (rel) => fs.readFileSync(path.join(__dirname, '..', 'src', rel), 'utf8');
// The flag sits in the same object literal as the subject: look a little before and after it.
const nearDigest = (text, needle, before = 250, after = 450) => {
  const i = text.indexOf(needle);
  assert.ok(i >= 0, needle + ' not found');
  return /digest: true/.test(text.slice(Math.max(0, i - before), i + after));
};

test('wiring: the wrap-up-over notice, blocking findings sent back, and parked leftover work are sent as digest', () => {
  assert.ok(nearDigest(srcOf('main/index.ts'), 'Wrap-up over: parked cards are back to todo'), 'Wrap-up over');
  assert.ok(nearDigest(srcOf('main/hive.ts'), 'blocking merge review finding(s), ${requeued'), 'blocking findings sent back');
  assert.ok(nearDigest(srcOf('main/hive.ts'), 'parked leftover work on'), 'parked leftover work');
});

test('wiring: the Boss inbox nudge peeks at the digest, and main takes the typed lines only once delivery is acknowledged', () => {
  const preload = srcOf('preload/index.ts');
  assert.ok(preload.includes("'hive:bossDigest'") && preload.includes("'hive:bossDigestDelivered'"), 'preload exposes peek and take');
  const main = srcOf('main/index.ts');
  assert.ok(/ipcMain\.handle\('hive:bossDigest',[^\n]*bossDigest\(\)/.test(main), 'the peek handler only reads');
  assert.ok(!/ipcMain\.handle\('hive:bossDigest',[\s\S]{0,200}takeBossDigest\(/.test(main), 'the peek handler takes nothing');
  assert.ok(/ipcMain\.handle\('hive:bossDigestDelivered'[\s\S]{0,300}takeBossDigest\(/.test(main), 'the delivered handler takes the typed lines');
  const hook = srcOf('renderer/src/hooks/useHive.ts');
  assert.ok(/inboxNudgeText\(batch\.ids,\s*'boss',[^,)]+,[^)]+\)/.test(hook), 'the Boss batch nudge carries the digest lines');
  const sent = hook.indexOf('if (sent) {');
  const take = hook.indexOf('hiveBossDigestDelivered(');
  assert.ok(sent >= 0 && take > sent, 'the lines are taken only after the nudge is acknowledged as sent');
});

// ---- 4. The hourly standup: the harness handles the sweep; it wakes only for real escalations ----

test('standupProblems names the Boss\'s unread only when mail has waited over an hour (it rode no nudge)', () => {
  const tasks = { tasks: [] };
  const fresh = { agents: [{ id: 'god', isGod: true, inboxBacklog: 3, inboxOldestSecAgo: 600, lastActiveSecAgo: 60 }] };
  assert.deepEqual(standupProblems(fresh, tasks), [], 'mail the batch nudge will deliver is not a standup problem');
  const stale = { agents: [{ id: 'god', isGod: true, inboxBacklog: 3, inboxOldestSecAgo: 7200, lastActiveSecAgo: 60 }] };
  assert.ok(standupProblems(stale, tasks).some((p) => /god: 3 unread/.test(p)), 'mail stuck past an hour is the safety net');
});

test('review r3: the sweep deps the hourly standup builds report only what can be acted on, and a quiet floor sends it as one Boss digest line', async (t) => {
  const { hive, filed } = await floor(t);
  const deps = (extra) => standupSweepDeps({ label: 'Ops standup', godId: 'god', head: null, leftovers: null, cleanup: false, send: (msg) => hive.send(msg, 'scheduler'), ...extra });
  assert.equal(deps({}).sweep, null, 'nothing to report');
  assert.equal(deps({ leftovers: 'stale leftovers' }).sweep, null, 'stale leftovers alone are no report');
  assert.equal(deps({ leftovers: 'L', cleanup: true }).sweep, 'L', 'leftovers safe to remove are reported');
  assert.equal(deps({ head: 'H', leftovers: 'L' }).sweep, 'H\n\nL', 'the scratch clean-up leads the report');
  let standups = 0;
  const acks = [];
  runOpsStandup({ mark: () => null, saveMark: () => {}, tasks: () => ({ tasks: [] }), logTail: () => [], godId: 'god', systemSenders: new Set(['scheduler']), send: () => { standups++; }, appendLog: () => {}, now: () => 1000, problems: () => [], ack: (note) => acks.push(note), ...deps({ head: 'H', leftovers: 'L', cleanup: true }) });
  assert.equal(standups, 0, 'the sweep is not a Needs-you problem: a quiet floor sends no standup');
  assert.equal(acks.length, 1, 'the quiet standup is filed');
  assert.equal(hive.inbox('god').length, 0, 'the sweep lands in no Boss inbox file, so it wakes nothing');
  const lines = hive.bossDigest();
  assert.equal(lines.length, 1, 'one digest line');
  assert.match(lines[0], /Ops standup: sweep report/);
  assert.ok(filed('god').some((m) => m.digest === true && m.body === 'H\n\nL'), 'the full report is filed for the record');
  const src = srcOf('main/index.ts');
  const start = src.indexOf('function sendOpsStandupWith(');
  assert.ok(start >= 0 && src.slice(start, src.indexOf('\n}\n', start)).includes('...standupSweepDeps('), 'the hourly standup hands runOpsStandup these deps');
});

// ---- 5. The Boss's task edits: the wrong form cannot be sent ----

test('an outbox task-create from the Boss accepts fromProposal, as create_card does, and shelves a backlog proposal', async (t) => {
  const { home, hive, outbox, log } = await floor(t);
  const dir = path.join(home, 'hive', 'card-proposals');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'p-now.json'), JSON.stringify({ title: 'Now card', when: 'now' }));
  fs.writeFileSync(path.join(dir, 'p-later.json'), JSON.stringify({ title: 'Later card', when: 'backlog' }));
  assert.equal(planTaskMessage({ act: 'task-create', sender: 'god', isBoss: true, tasks: [], now: '2026-12-08T12:00:00Z', body: { id: 'n1', title: 'Now card', description: 'd', project: 'PokeCamp', fromProposal: 'p-now.json' } }).ok, true);
  outbox('god', 'c1.json', { to: 'harness', act: 'task-create', body: { id: 'n1', title: 'Now card', description: 'd', project: 'PokeCamp', fromProposal: 'p-now.json' } });
  outbox('god', 'c2.json', { to: 'harness', act: 'task-create', body: { id: 'n2', title: 'Later card', description: 'd', project: 'PokeCamp', fromProposal: 'p-later.json' } });
  await hive.routeOnce();
  const cards = hive.tasks().tasks;
  const n1 = cards.find((c) => c.id === 'n1');
  const n2 = cards.find((c) => c.id === 'n2');
  assert.ok(n1, 'the now card exists');
  assert.equal(n1.backloggedAt, undefined);
  assert.ok(n2 && n2.backloggedAt, 'the backlog proposal is born shelved');
  assert.equal(hive.inbox('god').filter((m) => /refused/.test(m.subject)).length, 0, 'no refusal mail, so no wake');
  assert.equal(log('task-patch').filter((e) => e.ok === false).length, 0);
});

test('previewTaskMessage answers what the harness would do with a task edit, without applying it or mailing', async (t) => {
  const { hive } = await floor(t, [card({ status: 'todo' })]);
  const before = JSON.stringify(hive.tasks().tasks);
  const bad = hive.previewTaskMessage('god', 'task-patch', { id: 'c1', assignee: 4 });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /assignee must be text/);
  const good = hive.previewTaskMessage('god', 'task-patch', { id: 'c1', notesAppend: 'checked' });
  assert.equal(good.ok, true);
  assert.equal(JSON.stringify(hive.tasks().tasks), before, 'nothing applied');
  assert.equal(hive.inbox('god').length, 0, 'no refusal mail');
});

test('the Boss writing a task edit the harness would refuse into its outbox is denied in the same turn, with the reason', async (t) => {
  const { home, hive, agentDir } = await floor(t, [card({ status: 'todo' })]);
  const server = new HookServer(hive, () => null, () => ({ notifications: false }));
  const fire = (agentId, input) => server.handle({ hook_event_name: 'PreToolUse', agent_id: agentId, session_id: 's1', cwd: home, tool_name: 'Write', tool_input: input });
  const decision = (r) => r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision;
  const reason = (r) => r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecisionReason;
  const file = path.join(agentDir('god'), 'outbox', 'p.json');
  const bad = await fire('god', { file_path: file, content: JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'c1', assignee: 4 } }) });
  assert.equal(decision(bad), 'deny');
  assert.match(reason(bad), /assignee must be text/);
  assert.match(reason(bad), /patch_card|fix/i, 'the deny says how to send it right');
  const good = await fire('god', { file_path: file, content: JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'c1', notesAppend: 'ok' } }) });
  assert.notEqual(decision(good), 'deny');
  const mail = await fire('god', { file_path: file, content: JSON.stringify({ to: 'w1', act: 'inform', subject: 's', body: 'b' }) });
  assert.notEqual(decision(mail), 'deny', 'ordinary mail is not a task edit');
  const tool = await fire('god', { file_path: file, content: JSON.stringify({ to: 'harness', act: 'task-patch', receiptId: 'edit-x', body: { id: 'c1', assignee: 4 } }) });
  assert.notEqual(decision(tool), 'deny', 'a receipt-carrying edit is answered by its receipt');
  assert.equal(JSON.stringify(hive.tasks().tasks.find((c) => c.id === 'c1').assignee), JSON.stringify('w1'), 'the guard never applies anything');
});

// ---- 6. The Boss's rulings on the unclear types (Boss, 12-08 11:45 CST, recorded on the card) ----

test('Q1: a Boss stall notice is due only when its pending set changed; the same set again is a repeat', () => {
  const { BossStallGate } = loadTs('src/main/quotaWatch.ts');
  const gate = new BossStallGate();
  const first = gate.check('god', { taskIds: ['c1'], messageIds: ['m1'] }, 100, 1000);
  assert.equal(first.due, true);
  const again = gate.check('god', { taskIds: ['c1'], messageIds: ['m1'] }, 100, 2000);
  assert.equal(again.due, false, 'same set: logged, not mailed');
  assert.equal(again.key, first.key);
  assert.equal(gate.check('god', { taskIds: ['c2', 'c1'], messageIds: ['m1'] }, 100, 3000).due, true, 'a new pending card wakes again');
  const order = new BossStallGate();
  order.check('god', { taskIds: ['b', 'a'], messageIds: [] }, 0, 1000);
  assert.equal(order.check('god', { taskIds: ['a', 'b'], messageIds: [] }, 0, 2000).due, false, 'a set: order does not matter');
});

test('review r1: the Boss stall gate re-arms once the Boss makes progress, even for the same or an empty pending set', () => {
  const { BossStallGate } = loadTs('src/main/quotaWatch.ts');
  const gate = new BossStallGate();
  const same = { taskIds: ['c1'], messageIds: [] };
  assert.equal(gate.check('god', same, 100, 1000).due, true);
  assert.equal(gate.check('god', same, 100, 2000).due, false, 'still stuck since the notice: a repeat');
  assert.equal(gate.check('god', same, 2500, 5000).due, true, 'the Boss worked after the notice, then stalled again: a new stall');
  assert.equal(gate.check('god', same, 2500, 6000).due, false);
  const empty = new BossStallGate();
  assert.equal(empty.check('god', undefined, 0, 1000).due, true, 'a stall with nothing pending is mailed the first time');
  assert.equal(empty.check('god', { taskIds: [], messageIds: [] }, 0, 2000).due, false);
  assert.equal(empty.check('god', undefined, 1500, 3000).due, true, 'and again after progress');
  assert.equal(gate.check('other-god', same, 0, 1000).due, true, 'per agent');
});

test('wiring: the Boss stall escalation mails only when the stall gate says so and logs a repeat otherwise', () => {
  const src = srcOf('main/index.ts');
  const i = src.indexOf('hive.send(noProgressMail(a,');
  assert.ok(i >= 0);
  const block = src.slice(i - 900, i + 300);
  assert.ok(/bossStallGate\.check\(a\.id, work, activity, now\)/.test(block), 'the escalation consults the gate with the Boss\'s last activity');
  assert.ok(/'boss-stall-repeat'/.test(block), 'a repeat leaves a log row for the re-measure');
});

test('Q2: an answer the harness held for a busy worker is a digest line; an unroutable answer still wakes the Boss', async (t) => {
  const { hive } = await floor(t, [
    card({ id: 'c', status: 'blocked', humanQA: [{ q: 'Pick?', a: 'B', answeredAt: 'x' }] }),
    card({ id: 'other', status: 'doing' }),
    card({ id: 'u', assignee: undefined, status: 'blocked', humanQA: [{ q: 'Which?', a: 'A', answeredAt: 'x' }] })
  ]);
  hive.setLiveAgentSource(() => ['w1']);
  hive.routeHumanAnswer('c', 'Pick?', 'B');
  assert.equal(hive.inbox('god').length, 0, 'the harness routed it: nothing for the Boss to do');
  assert.ok(hive.bossDigest().some((l) => /answer held/.test(l)));
  hive.routeHumanAnswer('u', 'Which?', 'A');
  assert.equal(hive.inbox('god').filter((m) => /HUMAN ANSWER/.test(m.subject)).length, 1, 'no worker to route to: the Boss acts');
});

test('wiring: Related card changed (Q3), Quota refusal and Camp restart refused (Q5) are sent as digest', () => {
  assert.ok(nearDigest(srcOf('main/hive.ts'), 'subject: \u0060Related card changed: '), 'Related card changed');
  assert.ok(nearDigest(srcOf('main/index.ts'), 'subject: \u0060Quota refusal: '), 'Quota refusal');
  assert.ok(nearDigest(srcOf('main/hive.ts'), "subject: 'Camp restart refused'"), 'Camp restart refused');
});

test('Q4: an awaiting-merge card whose done reached the Boss within the hour is not a standup problem; one sitting past the hour is', () => {
  const now = Date.parse('2026-12-08T18:00:00Z');
  const fleet = { agents: [{ id: 'god', isGod: true }, { id: 'w1', lastActiveSecAgo: 60 }] };
  const tasks = { tasks: [
    { id: 'm1', status: 'blocked', review: { requestedAt: '2026-01-01T00:00:00Z' }, notes: 'awaiting boss merge', assignee: 'w1' },
    { id: 'm2', status: 'blocked', review: { requestedAt: '2026-01-01T00:00:00Z' }, notes: 'awaiting boss merge', assignee: 'w1' }
  ] };
  const doneAt = { m1: now - 10 * 60_000, m2: now - 2 * 3_600_000 };
  const problems = standupProblems(fleet, tasks, 1800, now, [], { lastDoneToBossAt: (id) => doneAt[id] });
  assert.ok(!problems.some((p) => p.startsWith('m1:')), 'its done just reached the Boss');
  assert.ok(problems.includes('m2: in review, not merged'), 'sat past the hour: the standup re-surfaces it');
  assert.ok(standupProblems(fleet, tasks, 1800, now, []).includes('m1: in review, not merged'), 'no done on record: still named');
});

test('wiring: the hourly standup passes each card\'s last done-to-Boss time from the log', () => {
  const src = srcOf('main/index.ts');
  const start = src.indexOf('function sendOpsStandupWith(');
  const body = src.slice(start, src.indexOf('\n}\n', start));
  assert.ok(/lastDoneToBossAt/.test(body));
});


// ---- 7. Merge review round 2 (Boss 12-08 12:30 CST) ----

test('review r2: a nudge marks only the digest lines it typed; older lines past the cap wait for the next nudge', async (t) => {
  const { bossDigestNudgeLines, BOSS_DIGEST_NUDGE_LINES } = loadTs('src/shared/hiveNudge.ts');
  const { hive } = await floor(t);
  const total = BOSS_DIGEST_NUDGE_LINES + 5;
  for (let i = 0; i < total; i++) hive.send({ to: 'boss', act: 'inform', subject: 'FYI number ' + i, body: 'b', digest: true }, 'harness');
  const peek = hive.bossDigest();
  assert.equal(peek.length, total);
  const typed = bossDigestNudgeLines(peek);
  assert.equal(typed.length, BOSS_DIGEST_NUDGE_LINES, 'the nudge types the newest lines up to the cap');
  const text = inboxNudgeText(['m1'], 'boss', false, peek);
  for (const line of typed) assert.ok(text.includes(line.replace(/\s+/g, ' ').trim()), 'every marked line is in the typed nudge');
  assert.doesNotMatch(text, /FYI number 4\b/, 'the oldest lines are not typed');
  hive.takeBossDigest(typed);
  const left = hive.bossDigest();
  assert.equal(left.length, 5, 'the untyped older lines stay pending');
  assert.match(inboxNudgeText(['m2'], 'boss', false, left), /FYI number 0\b/, 'and ride the next nudge');
  const hook = srcOf('renderer/src/hooks/useHive.ts');
  assert.ok(/bossDigestShown = bossDigestNudgeLines\(digest\)/.test(hook), 'the renderer marks the typed slice, not the whole peek');
});

test('review r2: a relative outbox path in a Boss Write is resolved against the hook payload cwd', async (t) => {
  const { home, hive, agentDir, log } = await floor(t, [card({ status: 'todo' })]);
  const server = new HookServer(hive, () => null, () => ({ notifications: false }));
  const fire = (cwd, filePath) => server.handle({ hook_event_name: 'PreToolUse', agent_id: 'god', session_id: 's1', ...(cwd ? { cwd } : {}), tool_name: 'Write', tool_input: { file_path: filePath, content: JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'c1', assignee: 4 } }) } });
  const decision = (r) => r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision;
  assert.equal(decision(await fire(agentDir('god'), path.join('outbox', 'p.json'))), 'deny', 'outbox/p.json from the Boss folder is its outbox');
  assert.equal(decision(await fire(path.join(agentDir('god'), 'outbox'), 'p.json')), 'deny', 'p.json from inside the outbox is its outbox');
  assert.notEqual(decision(await fire(agentDir('w1'), path.join('outbox', 'p.json'))), 'deny', 'the same relative path from another folder is not the Boss outbox');
  // Review r3: with no payload cwd the path is left as given. Camp runs from the Boss folder here, where placing
  // outbox/p.json against Camp's own cwd WOULD hit the Boss outbox; the Write gets what a Write off the outbox gets.
  const offOutbox = await fire(null, path.join(home, 'elsewhere', 'p.json'));
  const campCwd = process.cwd();
  process.chdir(agentDir('god'));
  let noCwd;
  try { noCwd = await fire(null, path.join('outbox', 'p.json')); } finally { process.chdir(campCwd); }
  assert.deepEqual(noCwd, offOutbox, 'with no payload cwd a relative path is not placed against Camp\'s own cwd');
  assert.equal(log('guard-deny').filter((e) => e.guard === 'boss-task-edit').length, 2, 'only the two Boss outbox writes were denied');
});

/** runOpsStandup deps for the sweep tests: a quiet or busy floor, a sweep report, and recorders. */
function sweepRun({ mark, sweep, problems = [], now = 1000 }) {
  const out = { sent: [], acks: [], digests: [], saved: null };
  runOpsStandup({
    mark: () => mark,
    saveMark: (m) => { out.saved = m; },
    tasks: () => ({ tasks: [] }),
    logTail: () => [],
    godId: 'god',
    systemSenders: new Set(['scheduler']),
    send: (note) => out.sent.push(note),
    appendLog: () => {},
    now: () => now,
    problems: () => problems,
    ack: (note) => out.acks.push(note),
    sweep,
    digestSweep: (text) => out.digests.push(text)
  });
  return out;
}
const SWEEP = 'Scratch clean-up: 2 worktrees safe to remove (listed below)';

test('review r2: the standup sweep line is remembered in the persisted standup mark, so a Camp restart does not repeat it', () => {
  const first = sweepRun({ mark: null, sweep: SWEEP });
  assert.deepEqual(first.digests, [SWEEP], 'a quiet floor sends a new sweep report as one digest line');
  assert.equal(first.acks.length, 1);
  assert.ok(first.saved && typeof first.saved.sweep === 'string' && first.saved.sweep.length > 0, 'the mark records the sweep it delivered');
  // A restarted Camp has no memory but the persisted mark; the floor moved, the sweep did not.
  const again = sweepRun({ mark: { ...first.saved, tasks: 'moved' }, sweep: SWEEP, now: 2000 });
  assert.equal(again.acks.length, 1, 'the quiet standup is still filed');
  assert.deepEqual(again.digests, [], 'the same sweep is not sent again after a restart');
  assert.equal(again.saved.sweep, first.saved.sweep, 'the remembered sweep carries forward');
  const changed = sweepRun({ mark: { ...again.saved, tasks: 'moved again' }, sweep: SWEEP + ' and 1 stray file', now: 3000 });
  assert.equal(changed.digests.length, 1, 'a changed sweep is sent');
  const none = sweepRun({ mark: { ...changed.saved, tasks: 'moved a third time' }, sweep: null, now: 4000 });
  assert.deepEqual(none.digests, []);
  assert.equal(none.saved.sweep, changed.saved.sweep, 'an hour with nothing to report keeps the last sweep remembered');
});

test('review r2: a non-quiet standup that carried the sweep records it, so the next quiet hour does not resend it', () => {
  const busy = sweepRun({ mark: null, sweep: SWEEP, problems: ['w1: stalled 2h'] });
  assert.equal(busy.sent.length, 1, 'a floor with problems sends the standup (the sweep rides its body)');
  assert.deepEqual(busy.digests, [], 'no separate digest line for a sweep the standup carried');
  assert.ok(busy.saved && busy.saved.sweep, 'the sent standup records the sweep');
  const quiet = sweepRun({ mark: { ...busy.saved, tasks: 'moved' }, sweep: SWEEP, now: 2000 });
  assert.equal(quiet.acks.length, 1);
  assert.deepEqual(quiet.digests, [], 'the next quiet hour does not resend the same sweep');
});

/** One hourly standup as sendOpsStandupWith runs it: the mark read from and written to a JSON key-value store (as
 *  persist.getKv/setKv do, so each read is a fresh object) and the sweep deps built by standupSweepDeps. */
function storedStandupHour(hive, kv, { godId = 'god', tasks, now, head, leftovers, cleanup }) {
  const key = 'missions.opsStandup.lastDelivered';
  const out = { sent: 0, acks: 0, mailed: [] };
  runOpsStandup({
    mark: () => (kv.has(key) ? JSON.parse(kv.get(key)) : null),
    saveMark: (m) => { kv.set(key, JSON.stringify(m)); },
    tasks: () => tasks,
    logTail: () => [],
    godId,
    systemSenders: new Set(['scheduler']),
    send: () => { out.sent++; },
    appendLog: () => {},
    now: () => now,
    problems: () => [],
    ack: () => { out.acks++; },
    ...standupSweepDeps({ label: 'Ops standup', godId, head, leftovers, cleanup, send: (msg) => { out.mailed.push(msg); hive.send(msg, 'scheduler'); } })
  });
  return out;
}
const SWEEP_HEAD = 'Scratch clean-up: removed 2 worktrees already on the remote';
const SWEEP_LEFTOVERS = 'Leftovers safe to remove: 1 stray worktree';

test('review r4: with a Boss id other than "god" the sweep report is addressed to that id and lands in its digest', async (t) => {
  const { hive, agentDir, filed } = await floor(t, [], 'pikachu-x');
  const hour = storedStandupHour(hive, new Map(), { godId: 'pikachu-x', tasks: { tasks: [] }, now: 1000, head: SWEEP_HEAD, leftovers: SWEEP_LEFTOVERS, cleanup: true });
  assert.equal(hour.sent, 0, 'a quiet floor sends no standup');
  assert.equal(hour.acks, 1, 'the quiet standup is filed');
  assert.deepEqual(hour.mailed.map((m) => m.to), ['pikachu-x'], 'the report is addressed to the Boss id it was given, not the "god" alias');
  assert.equal(hive.inbox('pikachu-x').length, 0, 'no inbox file, so it wakes nothing');
  const lines = hive.bossDigest();
  assert.equal(lines.length, 1, 'one digest line for the Boss');
  assert.match(lines[0], /Ops standup: sweep report/);
  assert.ok(fs.existsSync(path.join(agentDir('pikachu-x'), 'digest.jsonl')), 'the line is in pikachu-x\'s digest file');
  assert.deepEqual(filed('pikachu-x').filter((m) => m.digest === true).map((m) => m.body), [`${SWEEP_HEAD}\n\n${SWEEP_LEFTOVERS}`], 'the full report is filed under pikachu-x');
  assert.equal(fs.existsSync(agentDir('god')), false, 'nothing is filed under a "god" folder');
});

test('review r4: two quiet standups with the same sweep and a Camp restart between them send one digest line, carrying head and leftovers', async (t) => {
  const { hive, filed } = await floor(t);
  const kv = new Map();
  const sweep = { head: SWEEP_HEAD, leftovers: SWEEP_LEFTOVERS, cleanup: true };
  const first = storedStandupHour(hive, kv, { tasks: { tasks: [] }, now: 1000, ...sweep });
  // A restarted Camp keeps nothing in memory but the stored mark; the floor moved, the sweep did not.
  const second = storedStandupHour(hive, kv, { tasks: { tasks: [card()] }, now: 1000 + 3600e3, ...sweep });
  assert.equal(first.sent + second.sent, 0, 'neither quiet hour sends a standup');
  assert.equal(first.acks + second.acks, 2, 'both hours file a quiet standup (the second was not skipped as unchanged)');
  assert.equal(first.mailed.length + second.mailed.length, 1, 'the sweep is mailed once');
  const lines = hive.bossDigest();
  assert.equal(lines.length, 1, 'exactly one digest line across the two hours');
  assert.match(lines[0], new RegExp(`Ops standup: sweep report \\(${SWEEP_HEAD}`), 'the line leads with the scratch clean-up head');
  assert.deepEqual(filed('god').filter((m) => m.digest === true).map((m) => m.body), [`${SWEEP_HEAD}\n\n${SWEEP_LEFTOVERS}`], 'the filed report is the head above the leftovers');
  // Leftovers the Boss cannot act on now (cleanup false, no head) are no report, so a third hour adds no line.
  const stale = storedStandupHour(hive, kv, { tasks: { tasks: [card({ status: 'todo' })] }, now: 1000 + 7200e3, head: null, leftovers: 'stale leftovers', cleanup: false });
  assert.equal(stale.acks, 1);
  assert.deepEqual(stale.mailed, [], 'stale leftovers alone mail nothing');
  assert.equal(hive.bossDigest().length, 1);
});
