'use strict';

// The Codex adapter tells the ~/.claude test-scope hook which engine is calling, so the
// hook's denial offers only the options that engine has (run_in_background is Claude-only).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { CLAUDE_HOOK_ADAPTER } = loadTs('src/main/claudeHookAdapter.ts');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-test-scope-engine-'));
const file = path.join(dir, 'claude-hook-adapter.cjs');
fs.writeFileSync(file, CLAUDE_HOOK_ADAPTER);
const A = require(file);
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a Codex shell call carries engine codex into the Claude-shaped hook payload', () => {
  const [call] = A.translate({ tool_name: 'exec_command', cwd: '/r', tool_input: { cmd: 'npm test' } });
  assert.equal(call.engine, 'codex');
  assert.equal(call.tool_name, 'Bash');
  assert.deepEqual(call.tool_input, { command: 'npm test' });
});

test('the engine field is set on every translated call, including apply_patch edits', () => {
  const patch = ['*** Begin Patch', '*** Add File: notes/new.md', '+hello', '*** End Patch'].join('\n');
  const calls = A.translate({ tool_name: 'apply_patch', cwd: '/r', tool_input: { input: patch } });
  assert.ok(calls.length > 0);
  for (const c of calls) assert.equal(c.engine, 'codex');
});

// HookServer path: a non-Claude provider's PreToolUse goes through the studio dispatcher,
// which builds the canonical payload. The engine it was called with must survive into it.
const { normalizeToolCalls } = loadTs('src/main/studioHooks.ts');

test('a HookServer shell call carries the provider as engine into the canonical payload', () => {
  const [call] = normalizeToolCalls('PreToolUse', {
    tool_name: 'exec_command', cwd: '/r', engine: 'antigravity', tool_input: { command: 'npm test' },
  });
  assert.equal(call.engine, 'antigravity');
  assert.equal(call.tool_name, 'Bash');
});

test('a HookServer call with no engine leaves the field absent, which the hook reads as claude', () => {
  const [call] = normalizeToolCalls('PreToolUse', { tool_name: 'Bash', cwd: '/r', tool_input: { command: 'npm test' } });
  assert.equal('engine' in call, false);
});
