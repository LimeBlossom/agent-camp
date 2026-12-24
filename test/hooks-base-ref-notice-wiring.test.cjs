'use strict';

// Card task-20261211010103-loccvm (from 3986): the base-ref notice reaches a worker through HookServer, and
// neither the Boss nor a reviewer is handed the worker text (their route is not "commit and finish_card").

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { HOOK_FRAME_JS } = loadTs('src/main/hookFrame.ts');

const REFUSAL = "error: cannot lock ref 'refs/heads/lime/local': Read-only file system";

async function serverWith(t, agents, { projects = [{ name: 'PokeCamp', repo: '/repo/pokecamp', base: 'lime/local' }] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'base-ref-hook-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  hive.setUserConfigHome(home);
  for (const a of agents) await hive.ensureAgent({ provider: 'claude', cwd: home, name: a.id, ...a });
  fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks: [] }), 'utf8');
  fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify(projects), 'utf8');
  return new HookServer(hive, () => null, () => ({ notifications: false }));
}

const campFrame = new Function(`${HOOK_FRAME_JS}\nreturn campFrame;`)();

/** The payload as the server gets it: framed by the shim's own code, which drops undeclared fields. */
const post = (agentId, over = {}) => JSON.parse(campFrame({
  hook_event_name: 'PostToolUseFailure', agent_id: agentId, session_id: 'sess-1', tool_name: 'Bash', tool_use_id: 'toolu_1',
  tool_input: { command: 'git branch -f lime/local HEAD' }, error: REFUSAL, ...over
}).text);

const contextOf = (res) => (res && res.hookSpecificOutput && res.hookSpecificOutput.additionalContext) || '';

const AGENTS = [
  { id: 'grookey-1' },
  { id: 'god', isGod: true },
  { id: 'rev-1', role: 'Code Reviewer' }
];

test('a worker whose base update was refused gets the merge-tool line, on a failure and on a failed-looking PostToolUse', async (t) => {
  const server = await serverWith(t, AGENTS);
  const failure = contextOf(await server.handle(post('grookey-1')));
  assert.match(failure, /lime\/local/);
  assert.match(failure, /merge tool/);
  assert.match(failure, /finish_card/);
  const ok = contextOf(await server.handle(post('grookey-1', { hook_event_name: 'PostToolUse', error: undefined, tool_response: { stderr: REFUSAL } })));
  assert.match(ok, /merge tool/);
});

test('a Claude worker\'s generated settings send failed tool calls to the shim', async (t) => {
  const server = await serverWith(t, AGENTS);
  const settings = JSON.parse(fs.readFileSync(path.join(server.hive.root(), 'agents', 'grookey-1', 'settings.json'), 'utf8'));
  const failure = settings.hooks.PostToolUseFailure;
  assert.ok(failure, 'without this entry Claude never runs the shim for a failed call, so the notice cannot fire');
  assert.equal(failure[0].matcher, '*');
  assert.match(failure[0].hooks[0].command, /cth-hook\.cjs/);
});

test('the Boss never gets the worker text', async (t) => {
  const server = await serverWith(t, AGENTS);
  assert.doesNotMatch(contextOf(await server.handle(post('god'))), /merge tool|finish_card/);
});

test('a reviewer never gets the worker text', async (t) => {
  const server = await serverWith(t, AGENTS);
  assert.doesNotMatch(contextOf(await server.handle(post('rev-1'))), /merge tool|finish_card/);
});

test('no notice for an own-branch error, a look-alike base, an unrelated tool or a hive with no projects', async (t) => {
  const server = await serverWith(t, AGENTS);
  for (const error of ["error: cannot lock ref 'refs/heads/tepig/x': Read-only file system", "error: cannot lock ref 'refs/heads/lime/local-old': Read-only file system", 'ls: nope']) {
    assert.doesNotMatch(contextOf(await server.handle(post('grookey-1', { error }))), /merge tool/);
  }
  const none = await serverWith(t, AGENTS, { projects: [] });
  assert.doesNotMatch(contextOf(await none.handle(post('grookey-1'))), /merge tool/);
});

test('no notice for read-only output quoting the refusal, or a remote push rejection', async (t) => {
  const server = await serverWith(t, AGENTS);
  const quoted = "error: cannot lock ref 'refs/heads/lime/local': failed to update ref";
  for (const over of [
    { hook_event_name: 'PostToolUse', tool_name: 'Read', error: undefined, tool_response: { file: { content: quoted } } },
    { hook_event_name: 'PostToolUse', error: undefined, tool_response: { stdout: quoted, stderr: '' } },
    { hook_event_name: 'PostToolUse', error: undefined, tool_response: { stderr: ' ! [remote rejected] HEAD -> lime/local (failed to update ref)' } }
  ]) assert.doesNotMatch(contextOf(await server.handle(post('grookey-1', over))), /merge tool/);
});

test('a non-Bash tool failure quoting the refusal gives no notice', async (t) => {
  const server = await serverWith(t, AGENTS);
  assert.doesNotMatch(contextOf(await server.handle(post('grookey-1', { tool_name: 'Read', tool_input: { file_path: '/x' } }))), /merge tool/);
});

test('the notice shares one additionalContext with the other injections instead of replacing them', async (t) => {
  const server = await serverWith(t, AGENTS);
  server.control = { shouldHalt: () => false, takeSteer: (id) => (id === 'grookey-1' ? 'STEER-LINE' : null) };
  const text = contextOf(await server.handle(post('grookey-1', { hook_event_name: 'PostToolUse', error: undefined, tool_response: { stderr: REFUSAL } })));
  assert.match(text, /STEER-LINE/);
  assert.match(text, /merge tool/);
});
