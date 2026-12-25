'use strict';

// Wiring test: a non-Claude PreToolUse driven through HookServer must hand the
// ~/.claude test-scope hook the calling provider as "engine". Dropping the
// { ...p, engine: provider } spread at src/main/hooks.ts makes this fail.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: {
    Notification: class {
      show() {}
      static isSupported() { return false; }
    }
  }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

const CONFIG = { notifications: false };

async function setup(t, { agentId, provider }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-test-scope-hookserver-'));
  t.after(() => rmTree(home));

  // A CLAUDE_CONFIG_DIR whose settings.json registers the real hook's file name
  // (test-scope-check.sh is on the studio allowlist) as a Bash PreToolUse hook.
  // The stand-in script records the stdin it was given, one payload per line.
  const claudeDir = path.join(home, 'claude-cfg');
  const hooksDir = path.join(claudeDir, 'hooks');
  const tracePath = path.join(home, 'hook-trace.jsonl');
  fs.mkdirSync(hooksDir, { recursive: true });
  const scope = path.join(hooksDir, 'test-scope-check.sh');
  fs.writeFileSync(scope, `#!/usr/bin/env bash\ncat >> "${tracePath}"; echo >> "${tracePath}"\n`, { mode: 0o755 });
  const settings = {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `bash "${scope}"` }] }],
    },
  };
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');

  const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  t.after(() => {
    if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
  });

  const hive = new HiveManager(() => home);
  hive.setUserConfigHome(home);
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  // The agy spawn check needs a camp script that exists; the bundled one is only in a build.
  const campScript = path.join(home, 'camp-server.js');
  fs.writeFileSync(campScript, '');
  hive.setCampMcpServerPath(campScript);
  await hive.ensureAgent({ id: agentId, name: 'Grookey', isGod: false, provider, cwd: home });
  fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks: [] }), 'utf8');
  const server = new HookServer(hive, () => null, () => CONFIG, undefined);
  // Real hooks have time limits (studioHookLimits.ts). This wiring test waits for the hook to end (0 is execFile's "no timeout"),
  // and records any skipped hook so a failure names it.
  const warnings = [];
  server.studioHookOptions = { perHookTimeoutMs: 0, totalBudgetMs: Infinity, guardBudgetMs: Infinity, onWarn: (w) => warnings.push(w) };

  function readTrace() {
    if (!fs.existsSync(tracePath)) return [];
    return fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }
  return { home, server, warnings, readTrace };
}

for (const provider of ['codex', 'antigravity']) {
  test(`HookServer hands the ${provider} provider to the test-scope hook as engine`, async (t) => {
    const agentId = `grookey-${provider}`;
    const { home, server, warnings, readTrace } = await setup(t, { agentId, provider });

    await server.handle({
      hook_event_name: 'PreToolUse',
      agent_id: agentId,
      cwd: home,
      tool_name: provider === 'codex' ? 'exec_command' : 'run_command',
      tool_input: provider === 'codex' ? { cmd: 'npm test' } : { CommandLine: 'npm test' },
    });

    assert.deepEqual(warnings, [], 'no studio hook may be skipped');
    const trace = readTrace();
    assert.equal(trace.length, 1, 'the test-scope hook must run once for a Bash call');
    assert.equal(trace[0].tool_name, 'Bash');
    assert.equal(trace[0].engine, provider);
  });
}
