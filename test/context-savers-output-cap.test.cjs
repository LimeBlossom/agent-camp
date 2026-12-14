'use strict';

// Card task-20261208092826-2395 step 1: a Claude worker's large script or shell output
// enters its context as head + tail with a path to the whole text, not in full. Camp's
// PostToolUse hook returns updatedToolOutput (Claude Code replaces the output before the
// model sees it; checked live on claude 2.1.339 for REPL results delivered by Poll and by
// the harness wait). Inner REPL calls (tool_use_id "repl_...") hand their output to the
// script, not the model, so they stay whole.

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

const { excerptToolOutput, pruneOldOutputs, EXCERPT_HEAD_CHARS, EXCERPT_TAIL_CHARS, FALLBACK_OUTPUT_TTL_MS, OUTPUT_PART_CAP_CHARS, TOOL_OUTPUT_DIR } = loadTs('src/main/contextSavers.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

const big = (n, tag) => tag + 'x'.repeat(n - tag.length * 2) + tag.split('').reverse().join('');

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-savers-'));
  t.after(() => rmTree(dir));
  return dir;
}

function savedPath(text) {
  const m = /(\/\S+\.txt)/.exec(text);
  assert.ok(m, 'the excerpt names the file holding the whole output: ' + text.slice(0, 200));
  return m[1];
}

function assertExcerpt(excerpt, original, dir, spillBase = dir) {
  assert.equal(typeof excerpt, 'string');
  assert.ok(excerpt.length <= OUTPUT_PART_CAP_CHARS, 'excerpt is ' + excerpt.length + ' chars, cap ' + OUTPUT_PART_CAP_CHARS);
  assert.ok(excerpt.startsWith(original.slice(0, 200)), 'keeps the head');
  assert.ok(excerpt.endsWith(original.slice(-200)), 'keeps the tail');
  const file = savedPath(excerpt);
  assert.ok(file.startsWith(path.join(spillBase, TOOL_OUTPUT_DIR)), file + ' is under ' + spillBase);
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'the file holds the whole output');
}

test('the cap is a named constant well under the CLI per-part limit', () => {
  assert.equal(typeof OUTPUT_PART_CAP_CHARS, 'number');
  assert.ok(OUTPUT_PART_CAP_CHARS >= 4000 && OUTPUT_PART_CAP_CHARS <= 12000, String(OUTPUT_PART_CAP_CHARS));
});

test('a REPL result over the cap becomes head + tail + path; every other field is kept', (t) => {
  const dir = scratch(t);
  const result = big(OUTPUT_PART_CAP_CHARS * 3, 'HEADMARK');
  const response = { code: '1+1', result, stdout: 'log line', stderr: '', toolsUsed: ['Read'], images: [] };
  const out = excerptToolOutput({ tool_name: 'REPL', tool_use_id: 'toolu_01', tool_response: response, scratchpad_dir: dir, session_id: 's1' });
  assert.ok(out, 'rewritten');
  assert.deepEqual(Object.keys(out).sort(), Object.keys(response).sort(), 'same shape, or Claude Code ignores the rewrite');
  assertExcerpt(out.result, result, dir);
  assert.equal(out.stdout, 'log line');
  assert.equal(out.code, '1+1');
  assert.deepEqual(out.toolsUsed, ['Read']);
});

test('REPL logs (stdout) over the cap are cut the same way, each part to its own file', (t) => {
  const dir = scratch(t);
  const stdout = big(OUTPUT_PART_CAP_CHARS * 2, 'LOGMARK');
  const result = big(OUTPUT_PART_CAP_CHARS + 500, 'RESMARK');
  const out = excerptToolOutput({ tool_name: 'REPL', tool_use_id: 'toolu_02', tool_response: { code: 'c', result, stdout, stderr: '' }, scratchpad_dir: dir });
  assertExcerpt(out.stdout, stdout, dir);
  assertExcerpt(out.result, result, dir);
  assert.notEqual(savedPath(out.stdout), savedPath(out.result));
});

test('a cut never splits a UTF-16 surrogate pair (emoji at both cut points)', (t) => {
  const dir = scratch(t);
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  // One leading char puts every high surrogate on an odd index, so the even head cut point
  // falls inside a pair; the trailing char does the same for the tail cut point.
  const emoji = String.fromCodePoint(0x1f600);
  const result = 'a' + emoji.repeat(OUTPUT_PART_CAP_CHARS * 2) + 'b';
  assert.equal(lone.test(result), false);
  const out = excerptToolOutput({ tool_name: 'REPL', tool_use_id: 'toolu_emoji', tool_response: { code: 'c', result, stdout: '', stderr: '' }, scratchpad_dir: dir });
  assertExcerpt(out.result, result, dir);
  assert.equal(lone.test(out.result), false, 'no lone surrogate in the excerpt');
});

test('output at or under the cap is left alone (no rewrite at all)', (t) => {
  const dir = scratch(t);
  const exact = 'y'.repeat(OUTPUT_PART_CAP_CHARS);
  assert.equal(excerptToolOutput({ tool_name: 'REPL', tool_use_id: 'toolu_03', tool_response: { code: 'c', result: exact, stdout: 'a', stderr: '' }, scratchpad_dir: dir }), null);
  assert.equal(fs.existsSync(path.join(dir, TOOL_OUTPUT_DIR)), false, 'nothing written');
});

test('a top-level Bash call over the cap is cut; an inner REPL shell call is not', (t) => {
  const dir = scratch(t);
  const stdout = big(OUTPUT_PART_CAP_CHARS * 4, 'BASHMARK');
  const response = { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false };
  const out = excerptToolOutput({ tool_name: 'Bash', tool_use_id: 'toolu_04', tool_response: response, scratchpad_dir: dir });
  assert.deepEqual(Object.keys(out).sort(), Object.keys(response).sort());
  assertExcerpt(out.stdout, stdout, dir);
  assert.equal(out.interrupted, false);
  assert.equal(excerptToolOutput({ tool_name: 'Bash', tool_use_id: 'repl_9f1c', tool_response: response, scratchpad_dir: dir }), null,
    'a script reads its own shell output; cutting it would corrupt the script\'s data');
  assert.equal(excerptToolOutput({ tool_name: 'Bash', tool_use_id: 'toolu_05', tool_response: { ...response, isImage: true }, scratchpad_dir: dir }), null,
    'image output is not text');
});

test('other tools are never rewritten', (t) => {
  const dir = scratch(t);
  const text = big(OUTPUT_PART_CAP_CHARS * 2, 'OTHER');
  for (const tool_name of ['Poll', 'Edit', 'Write']) {
    assert.equal(excerptToolOutput({ tool_name, tool_use_id: 'toolu_06', tool_response: { content: text, stdout: text, result: text }, scratchpad_dir: dir }), null, tool_name);
  }
});

test('without a session scratchpad the whole output goes to the fallback dir', (t) => {
  const dir = scratch(t);
  const result = big(OUTPUT_PART_CAP_CHARS * 2, 'FALLBACK');
  const out = excerptToolOutput({ tool_name: 'REPL', tool_use_id: 'toolu_07', tool_response: { code: 'c', result, stdout: '', stderr: '' } }, { fallbackDir: dir });
  assert.ok(out);
  assert.equal(fs.readFileSync(savedPath(out.result), 'utf8'), result);
  assert.ok(savedPath(out.result).startsWith(dir));
});

test('a very long scratchpad path still leaves the excerpt within the cap', (t) => {
  const base = scratch(t);
  const deep = path.join(base, 'd'.repeat(200), 'e'.repeat(200), 'f'.repeat(200));
  const result = big(OUTPUT_PART_CAP_CHARS + 5000, 'LP');
  const out = excerptToolOutput({ tool_name: 'REPL', tool_use_id: 'toolu_long', scratchpad_dir: deep, tool_response: { code: 'c', result, stdout: '', stderr: '' } });
  assert.ok(out.result.length <= OUTPUT_PART_CAP_CHARS, 'excerpt ' + out.result.length + ' over cap');
  assert.ok(out.result.startsWith('LP') && out.result.endsWith('PL'));
  assert.equal(fs.readFileSync(savedPath(out.result), 'utf8'), result);
});

test('a scratchpad path over 3000 chars keeps the excerpt within the cap and the tail whole', (t) => {
  const base = scratch(t);
  let deep = base;
  while (deep.length < 3200) deep = path.join(deep, 'g'.repeat(200));
  const result = big(OUTPUT_PART_CAP_CHARS + 1000, 'LP');
  const out = excerptToolOutput({ tool_name: 'REPL', tool_use_id: 'toolu_vlong', scratchpad_dir: deep, tool_response: { code: 'c', result, stdout: '', stderr: '' } });
  assert.ok(out.result.length <= OUTPUT_PART_CAP_CHARS, 'excerpt ' + out.result.length + ' over cap');
  assert.ok(out.result.startsWith('LP') && out.result.endsWith(result.slice(-EXCERPT_TAIL_CHARS)), 'head and the full tail are kept');
  const name = /([^/\s]+\.txt)/.exec(out.result)[1];
  assert.equal(fs.readFileSync(path.join(deep, TOOL_OUTPUT_DIR, name), 'utf8'), result);
});

test('fallback-dir outputs older than the TTL are deleted on the next cut; scratchpad ones are left', (t) => {
  const dir = scratch(t);
  const old = path.join(dir, 'old-result.txt');
  const fresh = path.join(dir, 'fresh-result.txt');
  fs.writeFileSync(old, 'o'); fs.writeFileSync(fresh, 'f');
  const past = new Date(Date.now() - FALLBACK_OUTPUT_TTL_MS - 60000);
  fs.utimesSync(old, past, past);
  const result = big(OUTPUT_PART_CAP_CHARS + 100, 'FB');
  excerptToolOutput({ tool_name: 'REPL', tool_use_id: 'toolu_p', tool_response: { code: 'c', result, stdout: '', stderr: '' } }, { fallbackDir: dir });
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true);
  const pad = scratch(t);
  const keep = path.join(pad, TOOL_OUTPUT_DIR, 'old.txt');
  fs.mkdirSync(path.dirname(keep), { recursive: true }); fs.writeFileSync(keep, 'k'); fs.utimesSync(keep, past, past);
  excerptToolOutput({ tool_name: 'REPL', tool_use_id: 'toolu_q', scratchpad_dir: pad, tool_response: { code: 'c', result, stdout: '', stderr: '' } });
  assert.equal(fs.existsSync(keep), true);
  assert.doesNotThrow(() => pruneOldOutputs(path.join(dir, 'missing')));
});

test('a write failure degrades to no rewrite, never a throw', (t) => {
  const dir = scratch(t);
  const blocker = path.join(dir, 'not-a-dir');
  fs.writeFileSync(blocker, 'file where a directory should be');
  const result = big(OUTPUT_PART_CAP_CHARS * 2, 'NOWRITE');
  assert.equal(excerptToolOutput({ tool_name: 'REPL', tool_use_id: 'toolu_08', tool_response: { code: 'c', result, stdout: '', stderr: '' }, scratchpad_dir: blocker }), null);
});

async function serverWith(t, { agentId, provider = 'claude', isGod = false, control } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-savers-hook-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  hive.setUserConfigHome(home);
  await hive.ensureAgent({ id: agentId, name: agentId, isGod, provider, cwd: home });
  fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks: [] }), 'utf8');
  const server = new HookServer(hive, () => null, () => ({ notifications: false }), control);
  const pad = path.join(home, 'scratchpad');
  fs.mkdirSync(pad, { recursive: true });
  return { server, pad };
}

const replPost = (agentId, pad, result) => ({
  hook_event_name: 'PostToolUse', agent_id: agentId, session_id: 'sess-1', tool_name: 'REPL', tool_use_id: 'toolu_10',
  scratchpad_dir: pad, tool_input: { code: 'c' }, tool_response: { code: 'c', result, stdout: '', stderr: '' }
});

test('HookServer: a Claude worker\'s long REPL result comes back as updatedToolOutput', async (t) => {
  const { server, pad } = await serverWith(t, { agentId: 'grookey-1' });
  const result = big(OUTPUT_PART_CAP_CHARS * 3, 'WIRED');
  const res = await server.handle(replPost('grookey-1', pad, result));
  const hso = res && res.hookSpecificOutput;
  assert.ok(hso, 'a hookSpecificOutput is returned: ' + JSON.stringify(res).slice(0, 200));
  assert.equal(hso.hookEventName, 'PostToolUse');
  assertExcerpt(hso.updatedToolOutput.result, result, pad, path.join(os.homedir(), '.hive-scratch', 'grookey-1'));
});

test('HookServer: a short result, the Boss and a Codex worker get no rewrite', async (t) => {
  const w = await serverWith(t, { agentId: 'grookey-2' });
  const small = await w.server.handle(replPost('grookey-2', w.pad, 'short'));
  assert.equal(small?.hookSpecificOutput?.updatedToolOutput, undefined);
  const boss = await serverWith(t, { agentId: 'god', isGod: true });
  const b = await boss.server.handle(replPost('god', boss.pad, big(OUTPUT_PART_CAP_CHARS * 3, 'BOSS')));
  assert.equal(b?.hookSpecificOutput?.updatedToolOutput, undefined, 'the Boss reviews whole outputs');
  const cx = await serverWith(t, { agentId: 'charm-cx', provider: 'codex' });
  const c = await cx.server.handle({ ...replPost('charm-cx', cx.pad, big(OUTPUT_PART_CAP_CHARS * 3, 'CODEX')), tool_name: 'Bash',
    tool_response: { stdout: big(OUTPUT_PART_CAP_CHARS * 3, 'CODEX'), stderr: '', interrupted: false, isImage: false, noOutputExpected: false } });
  assert.equal(c?.hookSpecificOutput?.updatedToolOutput, undefined, 'Codex hooks cannot replace output');
});

test('HookServer: a queued steer and the excerpt travel in one hookSpecificOutput', async (t) => {
  const control = { shouldHalt: () => false, toolDecision: () => ({ deny: false }), takeSteer: () => 'STEER-NOW' };
  const { server, pad } = await serverWith(t, { agentId: 'grookey-3', control });
  const result = big(OUTPUT_PART_CAP_CHARS * 3, 'BOTH');
  const res = await server.handle(replPost('grookey-3', pad, result));
  assert.match(res.hookSpecificOutput.additionalContext, /STEER-NOW/);
  assertExcerpt(res.hookSpecificOutput.updatedToolOutput.result, result, pad, path.join(os.homedir(), '.hive-scratch', 'grookey-3'));
});

// ── card task-20261208223653-2471: 4000-char cap, Grep and Read, exemptions ──

test('the cap is 4000 and a 20k Bash result keeps the whole text in the spill file with its total size', (t) => {
  const dir = scratch(t);
  assert.equal(OUTPUT_PART_CAP_CHARS, 4000);
  const stdout = big(20000, 'TWENTYK');
  const out = excerptToolOutput({ tool_name: 'Bash', tool_use_id: 'toolu_20k', tool_input: { command: 'cat big' }, tool_response: { stdout, stderr: '', isImage: false }, scratchpad_dir: dir });
  assertExcerpt(out.stdout, stdout, dir);
  assert.match(out.stdout, /of 20000 chars/);
});

test('a Grep result over the cap is cut', (t) => {
  const dir = scratch(t);
  const content = big(12000, 'GREPMARK');
  const out = excerptToolOutput({ tool_name: 'Grep', tool_use_id: 'toolu_g', tool_input: { pattern: 'x' }, tool_response: { mode: 'content', numFiles: 3, content }, scratchpad_dir: dir });
  assert.equal(out.numFiles, 3);
  assertExcerpt(out.content, content, dir);
});

test('a Read result over the cap is cut inside file.content; other file fields stay', (t) => {
  const dir = scratch(t);
  const content = big(12000, 'READMARK');
  const out = excerptToolOutput({ tool_name: 'Read', tool_use_id: 'toolu_r', tool_input: { file_path: '/x/y.ts' }, tool_response: { type: 'text', file: { filePath: '/x/y.ts', content, numLines: 300, totalLines: 300 } }, scratchpad_dir: dir });
  assert.equal(out.type, 'text');
  assert.equal(out.file.filePath, '/x/y.ts');
  assert.equal(out.file.numLines, 300);
  assertExcerpt(out.file.content, content, dir);
});

test('under-cap output of every cut tool is untouched', (t) => {
  const dir = scratch(t);
  for (const [tool, resp] of [['Bash', { stdout: 'a'.repeat(3999), stderr: '' }], ['Grep', { content: 'b'.repeat(3999) }], ['Read', { type: 'text', file: { content: 'c'.repeat(3999) } }]]) {
    assert.equal(excerptToolOutput({ tool_name: tool, tool_use_id: 't', tool_input: {}, tool_response: resp, scratchpad_dir: dir }), null, tool);
  }
});

test('exemptions: hive-card, own inbox and card file reads, CAMP_FULL_OUTPUT=1, images pass whole', (t) => {
  const dir = scratch(t);
  const long = big(12000, 'EXEMPT');
  const cut = (tool_name, tool_input, tool_response) => excerptToolOutput({ tool_name, tool_use_id: 'toolu_e', tool_input, tool_response, scratchpad_dir: dir });
  assert.equal(cut('Bash', { command: 'hive-card task-1 --full' }, { stdout: long }), null);
  assert.equal(cut('Bash', { command: 'cd x && hive-card a b' }, { stdout: long }), null);
  assert.equal(cut('Bash', { command: 'CAMP_FULL_OUTPUT=1 cat big' }, { stdout: long }), null);
  assert.equal(cut('REPL', { code: '// CAMP_FULL_OUTPUT=1\nreturn 1' }, { result: long }), null);
  assert.equal(cut('Read', { file_path: '/h/agents/a/inbox/m1.json' }, { type: 'text', file: { content: long } }), null);
  assert.equal(cut('Read', { file_path: '/h/agents/a/my-tasks.md' }, { type: 'text', file: { content: long } }), null);
  assert.equal(cut('Bash', { command: 'cat big' }, { stdout: long, isImage: true }), null);
  assert.ok(cut('Bash', { command: 'cat hive-card-notes.txt' }, { stdout: long }), 'a file merely named like hive-card is cut');
});

test('review 1: a Read of a spill file range over the cap passes whole; a look-alike name is still cut', (t) => {
  const dir = scratch(t);
  const long = big(12000, 'SPILL');
  const cut = (file_path) => excerptToolOutput({ tool_name: 'Read', tool_use_id: 'toolu_s', tool_input: { file_path, offset: 1, limit: 400 }, tool_response: { type: 'text', file: { content: long } }, scratchpad_dir: dir });
  assert.equal(cut(path.join(dir, TOOL_OUTPUT_DIR, 'toolu_x-result.txt')), null);
  assert.ok(cut('/x/' + TOOL_OUTPUT_DIR + '-notes/a.txt'), 'only the spill folder itself is exempt');
});

test('merge review: Windows paths (backslashes) of a spill file and of the worker\'s own inbox and card files pass whole', (t) => {
  const dir = scratch(t);
  const long = big(12000, 'WIN');
  const cut = (file_path) => excerptToolOutput({ tool_name: 'Read', tool_use_id: 'toolu_w', tool_input: { file_path, offset: 1, limit: 400 }, tool_response: { type: 'text', file: { content: long } }, scratchpad_dir: dir });
  assert.equal(cut('C:\\s\\' + TOOL_OUTPUT_DIR + '\\x-result.txt'), null, 'a spill file read back on Windows');
  assert.equal(cut('C:\\h\\agents\\a\\inbox\\m1.json'), null, 'an inbox message on Windows');
  assert.equal(cut('C:\\h\\agents\\a\\my-tasks.md'), null);
  assert.equal(cut('C:\\h\\agents\\a\\memory.md'), null);
  assert.ok(cut('C:\\x\\' + TOOL_OUTPUT_DIR + '-notes\\a.txt'), 'a look-alike folder is still cut on Windows');
  assert.ok(cut('C:\\x\\notmy-tasks.md'), 'a look-alike file name is still cut');
});

test('a shim temp save the saver does not adopt is deleted, an adopted one is moved', (t) => {
  const dir = scratch(t);
  const mk = (name) => { const f = path.join(os.tmpdir(), 'camp-hook-out-' + name + '.txt'); fs.writeFileSync(f, 'whole'); t.after(() => fs.rmSync(f, { force: true })); return f; };
  const response = { stdout: 'a'.repeat(7500), stderr: '' };
  const saved = (f) => ({ stdout: { file: f, chars: 9000, lines: 1 } });
  const inner = mk('inner');
  assert.equal(excerptToolOutput({ tool_name: 'Bash', tool_use_id: 'repl_1', tool_response: response, saved_output: saved(inner), scratchpad_dir: dir }), null);
  assert.equal(fs.existsSync(inner), false, 'inner call: orphan removed');
  const image = mk('image');
  excerptToolOutput({ tool_name: 'Bash', tool_use_id: 'toolu_i', tool_response: { ...response, isImage: true }, saved_output: saved(image), scratchpad_dir: dir });
  assert.equal(fs.existsSync(image), false, 'image: orphan removed');
  const other = mk('other');
  excerptToolOutput({ tool_name: 'Write', tool_use_id: 'toolu_r', tool_response: response, saved_output: saved(other), scratchpad_dir: dir });
  assert.equal(fs.existsSync(other), false, 'other tool: orphan removed');
  const bad = mk('badshape');
  excerptToolOutput({ tool_name: 'Bash', tool_use_id: 'toolu_b', tool_response: { stdout: 'short', stderr: '' }, saved_output: saved(bad), scratchpad_dir: dir });
  assert.equal(fs.existsSync(bad), false, 'cut text not the shim shape: whole save adopted, not left in tmp');
  assert.equal(fs.readFileSync(path.join(dir, TOOL_OUTPUT_DIR, 'toolu_b-stdout.txt'), 'utf8'), 'whole', 'shape mismatch keeps the real whole output');
  const outside = path.join(dir, 'camp-hook-out-keep.txt');
  fs.writeFileSync(outside, 'x');
  excerptToolOutput({ tool_name: 'Bash', tool_use_id: 'toolu_o', tool_response: response, saved_output: saved(outside), scratchpad_dir: dir });
  assert.equal(fs.existsSync(outside), true, 'a file outside the temp dir is never deleted');
  const good = mk('good');
  const cut = 'h'.repeat(EXCERPT_HEAD_CHARS) + 't'.repeat(EXCERPT_TAIL_CHARS);
  const out = excerptToolOutput({ tool_name: 'Bash', tool_use_id: 'toolu_g', tool_response: { stdout: cut, stderr: '' }, saved_output: saved(good), scratchpad_dir: dir });
  assert.ok(out.stdout.includes('whole output:'));
  assert.equal(fs.existsSync(good), false);
  assert.equal(fs.readFileSync(path.join(dir, TOOL_OUTPUT_DIR, 'toolu_g-stdout.txt'), 'utf8'), 'whole', 'adopted save kept');
});

test('a shim save that cannot be moved is kept and named, not deleted', (t) => {
  const dir = scratch(t);
  const f = path.join(os.tmpdir(), 'camp-hook-out-nomove.txt');
  fs.writeFileSync(f, 'whole'); t.after(() => fs.rmSync(f, { force: true }));
  fs.mkdirSync(path.join(dir, TOOL_OUTPUT_DIR, 'toolu_n-stdout.txt'), { recursive: true });
  const cut = 'h'.repeat(EXCERPT_HEAD_CHARS) + 't'.repeat(EXCERPT_TAIL_CHARS);
  const out = excerptToolOutput({ tool_name: 'Bash', tool_use_id: 'toolu_n', tool_response: { stdout: cut, stderr: '' }, saved_output: { stdout: { file: f, chars: 9000, lines: 1 } }, scratchpad_dir: dir });
  assert.ok(out.stdout.includes(f), 'marker names the surviving whole file');
  assert.equal(fs.readFileSync(f, 'utf8'), 'whole');
});

test('HookServer: a PostToolUse frame with no agent id deletes its shim temp save', async (t) => {
  const f = path.join(os.tmpdir(), 'camp-hook-out-noagent.txt');
  fs.writeFileSync(f, 'whole'); t.after(() => fs.rmSync(f, { force: true }));
  const s = await serverWith(t, { agentId: 'x' });
  await s.server.handle({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_z', saved_output: { stdout: { file: f, chars: 9000, lines: 1 } }, tool_response: { stdout: 'a'.repeat(7500) } });
  assert.equal(fs.existsSync(f), false);
});

test('HookServer: the Boss and a Codex worker get their shim temp saves deleted too', async (t) => {
  const mk = (name) => { const f = path.join(os.tmpdir(), 'camp-hook-out-' + name + '.txt'); fs.writeFileSync(f, 'whole'); t.after(() => fs.rmSync(f, { force: true })); return f; };
  const post = (id, pad, f) => ({ ...replPost(id, pad, 'x'), tool_name: 'Bash', saved_output: { stdout: { file: f, chars: 9000, lines: 1 } },
    tool_response: { stdout: 'a'.repeat(7500), stderr: '', interrupted: false, isImage: false, noOutputExpected: false } });
  const boss = await serverWith(t, { agentId: 'god', isGod: true });
  const bf = mk('boss');
  await boss.server.handle(post('god', boss.pad, bf));
  assert.equal(fs.existsSync(bf), false, 'Boss: orphan removed');
  const cx = await serverWith(t, { agentId: 'charm-cx', provider: 'codex' });
  const cf = mk('codex');
  await cx.server.handle(post('charm-cx', cx.pad, cf));
  assert.equal(fs.existsSync(cf), false, 'Codex: orphan removed');
});

test('a shim-saved Read file.content is adopted and marked inside the cap; an exempt call drops its save', (t) => {
  const dir = scratch(t);
  const mk = (name) => { const f = path.join(os.tmpdir(), 'camp-hook-out-' + name + '.txt'); fs.writeFileSync(f, 'whole'); t.after(() => fs.rmSync(f, { force: true })); return f; };
  const cut = 'h'.repeat(EXCERPT_HEAD_CHARS) + 't'.repeat(EXCERPT_TAIL_CHARS);
  const rf = mk('read');
  const out = excerptToolOutput({ tool_name: 'Read', tool_use_id: 'toolu_rd', tool_input: { file_path: '/x/y.ts' }, tool_response: { type: 'text', file: { filePath: '/x/y.ts', content: cut } }, saved_output: { 'file.content': { file: rf, chars: 20000, lines: 1 } }, scratchpad_dir: dir });
  assert.ok(out.file.content.length <= OUTPUT_PART_CAP_CHARS, String(out.file.content.length));
  assert.match(out.file.content, /of 20000 chars/);
  assert.equal(out.file.filePath, '/x/y.ts');
  assert.equal(fs.existsSync(rf), false);
  assert.equal(fs.readFileSync(path.join(dir, TOOL_OUTPUT_DIR, 'toolu_rd-file-content.txt'), 'utf8'), 'whole');
  const ef = mk('exempt');
  assert.equal(excerptToolOutput({ tool_name: 'Bash', tool_use_id: 'toolu_ex', tool_input: { command: 'CAMP_FULL_OUTPUT=1 cat big' }, tool_response: { stdout: cut }, saved_output: { stdout: { file: ef, chars: 20000, lines: 1 } }, scratchpad_dir: dir }), null);
  assert.equal(fs.existsSync(ef), false, 'exempt: the model keeps its own whole output, the temp save goes');
});
