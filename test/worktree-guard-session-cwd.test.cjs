'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * Review send-back 1 of camp-live-session-worktree-deleted. A card session runs in its card worktree while its
 * registry cwd stays the agent's workspace, so the guard has to read the folder each session runs in. This cuts
 * the watchSessionFolders wiring out of mainPool.ts and drives it with a PTY session and a headless run.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const guard = loadTs('src/main/worktreeGuard.ts');
const { liveSessionOwners } = loadTs('src/main/poolWakeRetry.ts');
const { AgentSdkWorkerEngine } = loadTs('src/main/agentSdkWorker.ts');

const MAIN_POOL = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainPool.ts'), 'utf8');

/** The `watchSessionFolders({...});` call as mainPool.ts spells it, run over stubbed module state. */
function wire(deps) {
  const at = MAIN_POOL.indexOf('  watchSessionFolders({');
  const source = MAIN_POOL.slice(at, MAIN_POOL.indexOf('\n  });\n', at) + 6);
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function(...Object.keys(deps), js)(...Object.values(deps));
}

/** A headless run held open at its jail step, so the engine counts it as running in `cwd`. */
async function headlessRun(t, agentId, cwd) {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const engine = new AgentSdkWorkerEngine({ log: () => {}, hasKey: () => true, jail: () => held });
  const run = engine.wake({ agentId, wake: 'todo', cwd, prompt: 'x' });
  t.after(async () => { release({ ok: false, error: 'test over' }); await run; });
  return engine;
}

for (const kind of ['PTY', 'headless']) {
  test(`a live ${kind} session keeps its card worktree when its registry cwd is its workspace`, async (t) => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-wtcwd-')));
    t.after(() => { guard.watchSessionFolders(null); rmTree(tmp); });
    const scratch = path.join(tmp, 'scratch');
    const tree = path.join(scratch, 'snivy', 'GravityTactics-ui-pause-r1');
    const workspace = path.join(tmp, 'vault');
    fs.mkdirSync(tree, { recursive: true });
    fs.mkdirSync(workspace);
    const pty = kind === 'PTY';
    const ptyToAgent = new Map(pty ? [['pty-1', 'snivy']] : []);
    const agentSdkWorker = pty ? new AgentSdkWorkerEngine({}) : await headlessRun(t, 'snivy', tree);
    const rows = [];
    wire({
      watchSessionFolders: guard.watchSessionFolders,
      hive: { registry: () => ({ agents: { snivy: { cwd: workspace } } }), sessionCardOf: () => 'ui-pause-r1', appendLog: (row) => rows.push(row) },
      spawns: { active: () => [] },
      ptyToAgent,
      ptyManager: { list: () => (pty ? [{ id: 'pty-1', cwd: tree }] : []) },
      livePtyIds: () => new Set(ptyToAgent.keys()),
      liveSessionOwners,
      agentSdkWorker,
      hiveScratchRoot: () => scratch, homedir: () => tmp, join: path.join, HIVE_SCRATCH_NAME: '.hive-scratch'
    });

    const ran = [];
    const got = guard.removeWorktreeGuarded(tree, { reason: 'card closeout' }, (args) => ran.push(args));

    assert.match(got.refused ?? '', /belongs to snivy, whose session is live/);
    assert.deepEqual(ran, [], 'git never ran');
    assert.deepEqual(rows.map((r) => [r.kind, r.path, r.holder]), [['worktree-refused', tree, 'snivy']]);
  });
}
