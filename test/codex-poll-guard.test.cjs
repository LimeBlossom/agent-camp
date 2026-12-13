'use strict';

// camp-codex-no-poll-waits (Lime 2026-11-29). A Codex worker polled a running command with
// empty write_stdin and code-mode `wait` 47 times in one 27-minute session, each poll a full
// model call that resent the whole context. Codex never sends write_stdin or wait to the
// PreToolUse hook (that session fired 75 PreToolUse events, exactly its 70 nested exec_command,
// 4 view_image and 1 MCP calls), so the guard reads the rollout Codex appends instead.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

let guardModule = {};
try { guardModule = loadTs('src/main/codexPollGuard.ts'); } catch (e) { guardModule = { loadError: e }; }
const need = (name) => { if (!guardModule[name]) throw guardModule.loadError ?? new Error(`codexPollGuard.ts exports no ${name}`); return guardModule[name]; };
const codexPollCalls = (...a) => need('codexPollCalls')(...a);
const CodexPollGuard = function () { return new (need('CodexPollGuard'))(); };
const MAX_EMPTY_POLLS_IN_A_ROW = guardModule.MAX_EMPTY_POLLS_IN_A_ROW;

let seq = 0;
const at = () => new Date(Date.UTC(2026, 10, 29, 17, 0, seq++)).toISOString();
const execCall = (input) => JSON.stringify({ timestamp: at(), type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: `c${seq}`, input } });
const waitCall = (ms = 60000) => JSON.stringify({ timestamp: at(), type: 'response_item', payload: { type: 'function_call', name: 'wait', call_id: `w${seq}`, arguments: JSON.stringify({ cell_id: '27', yield_time_ms: ms }) } });
const tokens = () => JSON.stringify({ timestamp: at(), type: 'event_msg', payload: { type: 'token_count', info: null } });
const emptyPoll = (sid = 54005, ms = 60000) => execCall(`text(await tools.write_stdin({session_id:${sid},chars:"",yield_time_ms:${ms},max_output_tokens:350}))`);
const bareWritePoll = (sid = 54005) => execCall(`text(await tools.write_stdin({session_id:${sid},yield_time_ms:30000}))`);
const realWrite = (sid = 54005) => execCall(`text(await tools.write_stdin({session_id:${sid},chars:"y\\n"}))`);
const work = (cmd = 'git status') => execCall(`text(await tools.exec_command({cmd:\`${cmd}\`}))`);
const join = (...lines) => lines.join('\n') + '\n';

test('the limit is more than two empty polls in a row', () => {
  assert.equal(MAX_EMPTY_POLLS_IN_A_ROW, 2);
});

test('empty write_stdin (chars "" or omitted) and wait count as polls; a real write does not', () => {
  const c = codexPollCalls(join(work(), emptyPoll(), tokens(), bareWritePoll(), waitCall(), realWrite(), work()));
  assert.equal(c.emptyWriteStdin, 2);
  assert.equal(c.waits, 1);
  assert.equal(c.total, 3);
});

test('a streak is consecutive poll-only model calls; any other tool call ends it', () => {
  const c = codexPollCalls(join(emptyPoll(), waitCall(), emptyPoll(), work(), emptyPoll(), tokens(), emptyPoll()));
  assert.equal(c.maxStreak, 3);
  assert.equal(c.trailingStreak, 2, 'token_count events are not model tool calls and do not end a streak');
});

test('one exec cell that starts a command and loops on write_stdin inside the JS is one wait, not a streak', () => {
  const loop = execCall([
    '// @exec: {"yield_time_ms": 3600000}',
    'let r = await tools.exec_command({cmd:`node --test test/*.test.cjs`, yield_time_ms:30000});',
    'while (r.session_id) r = await tools.write_stdin({session_id:r.session_id, chars:"", yield_time_ms:300000});',
    'text(r.output)'
  ].join('\n'));
  const c = codexPollCalls(join(loop));
  assert.equal(c.trailingStreak, 0, 'a cell that also starts the command is work, not a poll');
  assert.equal(c.maxStreak, 0);
});

test('a first line cut by the tail is skipped, not thrown on', () => {
  const c = codexPollCalls('ession_id:1,chars:""})"}}\n' + join(emptyPoll()));
  assert.equal(c.total, 1);
});

test('the guard fires once when a streak passes the limit, and again only on a new streak', () => {
  const g = new CodexPollGuard();
  let text = join(work(), emptyPoll(), emptyPoll());
  assert.equal(g.check('charmander', text), null, 'two in a row is allowed');
  text += join(waitCall());
  const hit = g.check('charmander', text);
  assert.ok(hit, 'the third poll in a row trips the guard');
  assert.equal(hit.streak, 3);
  assert.match(hit.message, /end your turn: the result lands on your card/, 'card 2493: it says the result comes on the card');
  assert.match(hit.message, /end (your|the) turn/i);
  assert.match(hit.message, /one exec cell|ONE exec cell/i, 'it names the one blocking wait');
  text += join(emptyPoll());
  assert.equal(g.check('charmander', text), null, 'the same streak does not fire twice');
  text += join(work(), emptyPoll(), emptyPoll(), emptyPoll());
  assert.ok(g.check('charmander', text), 'a new streak past the limit fires again');
  assert.equal(g.check('bulbasaur', join(emptyPoll(), emptyPoll())), null, 'streaks are per agent');
});

// --- baseline script (card step 1) ---

// The recorded session the card measured; present only inside the hive that ran it.
const EVIDENCE = process.env.HIVE_ROOT
  ? path.join(process.env.HIVE_ROOT, 'agents', 'charmander-mv1d931e', '.codex', 'sessions', '2026', '11', '29', 'rollout-2026-11-29T11-21-42-01a22853-ae76-79d0-ad81-45cb6bea2eb1.jsonl')
  : '';

test('tools/codex-poll-count.cjs prints the poll counts per rollout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-codex-polls-'));
  try {
    const f = path.join(dir, 'rollout-x.jsonl');
    fs.writeFileSync(f, join(work(), emptyPoll(), waitCall(), emptyPoll(), work()));
    const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'tools', 'codex-poll-count.cjs'), f], { encoding: 'utf8' });
    assert.match(out, /empty_write_stdin=2 wait=1 total=3 max_streak=3/);
    assert.ok(out.includes(f));
  } finally { rmTree(dir); }
});

test('the 11-29 ShellCharger rollout counts 47 polls (31 empty write_stdin, 16 wait)', { skip: !(EVIDENCE && fs.existsSync(EVIDENCE)) && 'evidence rollout not in this hive' }, () => {
  const c = codexPollCalls(fs.readFileSync(EVIDENCE, 'utf8'));
  assert.equal(c.emptyWriteStdin, 31);
  assert.equal(c.waits, 16);
  assert.equal(c.total, 47);
  assert.ok(c.maxStreak > MAX_EMPTY_POLLS_IN_A_ROW, `max streak ${c.maxStreak}`);
});

// --- wiring: the guard runs on the rollout Camp already tails, and it is loud ---

test('index.ts runs the poll guard on Codex rollouts, logs the streak and steers the worker', () => {
  const src = indexSource();
  assert.match(src, /from '\.\/codexPollGuard'/);
  assert.match(src, /codexPollGuard\.check\(/);
  assert.match(src, /kind: 'codex-poll-streak'/);
  const at = src.indexOf("kind: 'codex-poll-streak'");
  assert.match(src.slice(at - 1500, at + 1500), /steer\(/, 'the worker is told, not only the log');
});
