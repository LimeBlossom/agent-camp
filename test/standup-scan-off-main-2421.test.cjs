'use strict';

// Card 2421: the hourly standup's scan (leftover worktrees, the vault's scratch citations,
// scratch holding, stray files) runs in a child process, so Camp's main thread stays free
// while it walks a hive the size of today's. Sizes: tasks.json 2,485 cards / 11.6 MB,
// log.jsonl 80 MB, 61 agents, 41 scratch folders, a 550-note vault (12-08).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ChildProcess, execFileSync } = require('node:child_process');
const { monitorEventLoopDelay } = require('node:perf_hooks');
require('../test-support/fixture-identity.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');
const { STALL_REPORT_MS } = loadTs('src/main/stallProbe.ts');
const { HOLD_IDLE_DAYS } = loadTs('src/main/scratchReclaim.ts');

const ROOT = path.join(__dirname, '..');
const LEDGER_CARDS = 2_500;
const CARD_TEXT_CHARS = 4_400;
const LOG_BYTES = 80 * 1024 * 1024;
const REGISTRY_AGENTS = 61;
const SCRATCH_AGENTS = 41;
const ENTRIES_PER_AGENT = 6;
const VAULT_DIRS = 40;
const NOTES_PER_DIR = 14;
const NOTE_CHARS = 9_000;
const VAULT_OTHER_FILES = 270;
const WORKTREES = 6;
const DAY_MS = 86_400_000;
const LAG_RESOLUTION_MS = 10;
const NS_PER_MS = 1e6;
const US_PER_MS = 1e3;

const filler = (n, seed) => {
  const words = ['camp', 'card', 'merge', 'worker', 'ledger', 'scratch', 'vault', 'tick', 'board', 'review'];
  let s = '';
  for (let i = 0; s.length < n; i++) s += words[(i * 7 + seed) % words.length] + ' ';
  return s.slice(0, n);
};
const agentName = (i) => 'Wk' + String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26)) + 'r';

function setOld(p, days) {
  const at = new Date(Date.now() - days * DAY_MS);
  const walk = (q) => {
    if (fs.statSync(q).isDirectory()) for (const n of fs.readdirSync(q)) walk(path.join(q, n));
    fs.utimesSync(q, at, at);
  };
  walk(p);
}

function buildHive(t) {
  const base = makeTempDir(t, 'md-standup-2421-');
  const home = path.join(base, 'home');
  const scratch = path.join(home, '.hive-scratch');
  const hiveRoot = path.join(base, 'hive');
  const vault = path.join(base, 'vault');
  const gameDev = path.join(home, 'GameDev');
  const jams = path.join(gameDev, '_Game Jams');
  for (const d of [scratch, hiveRoot, path.join(vault, '.obsidian'), path.join(home, 'Documents'), path.join(gameDev, 'GravityTactics'), path.join(jams, 'Jam1')]) fs.mkdirSync(d, { recursive: true });

  const agents = {};
  for (let i = 0; i < REGISTRY_AGENTS; i++) agents[`agent-${i}`] = { name: agentName(i), cwd: path.join(scratch, `agent-${i}`) };
  fs.writeFileSync(path.join(hiveRoot, 'registry.json'), JSON.stringify({ godId: 'agent-0', agents }, null, 2));

  const tasks = [];
  for (let i = 0; i < LEDGER_CARDS; i++) {
    tasks.push({ id: `task-${i}`, title: `Card ${i}`, status: i % 25 ? 'done' : 'todo', assignee: `agent-${i % REGISTRY_AGENTS}`, description: filler(CARD_TEXT_CHARS, i), notes: [filler(200, i + 1)] });
  }
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks }, null, 2));

  const rows = [];
  for (let i = 0; i < 2000; i++) rows.push(JSON.stringify({ ts: 1_796_700_000_000 + i, kind: i % 10 ? 'main-stall' : 'message', what: 'heartbeat', ms: 120, act: 'done', cardId: `task-${i}`, delivered: ['agent-0'] }));
  const block = Buffer.from(rows.join('\n') + '\n');
  const fd = fs.openSync(path.join(hiveRoot, 'log.jsonl'), 'w');
  for (let written = 0; written < LOG_BYTES; written += block.length) fs.writeSync(fd, block);
  fs.closeSync(fd);

  for (let i = 0; i < SCRATCH_AGENTS; i++) {
    for (let j = 0; j < ENTRIES_PER_AGENT; j++) {
      const d = path.join(scratch, `agent-${i}`, `work-${j}`);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'notes.md'), filler(500, j));
      fs.writeFileSync(path.join(d, 'out.json'), '{}');
    }
  }
  const held = path.join(scratch, 'agent-1', 'old-notes');
  const cited = path.join(scratch, 'agent-2', 'cited-old');
  for (const d of [held, cited]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'draft.md'), filler(300, 3));
    setOld(d, HOLD_IDLE_DAYS * 2);
  }

  const repo = path.join(home, 'src', 'proj');
  fs.mkdirSync(repo, { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'proj\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-q', '-m', 'init');
  for (let k = 0; k < WORKTREES; k++) git(repo, 'worktree', 'add', '-q', '-b', `wt-${k}`, path.join(scratch, `agent-${10 + k}`, `proj-wt-${k}`));

  for (let d = 0; d < VAULT_DIRS; d++) {
    const dir = path.join(vault, `Area ${d}`);
    fs.mkdirSync(dir, { recursive: true });
    for (let n = 0; n < NOTES_PER_DIR; n++) fs.writeFileSync(path.join(dir, `Note ${n}.md`), filler(NOTE_CHARS, d + n));
  }
  for (let f = 0; f < VAULT_OTHER_FILES; f++) fs.writeFileSync(path.join(vault, `Area ${f % VAULT_DIRS}`, `img-${f}.png`), 'png');
  fs.writeFileSync(path.join(vault, 'Area 0', 'Draft index.md'), 'The draft lives in ~/.hive-scratch/agent-2/cited-old until it ships.\n');

  const strayDirs = [home, gameDev, jams];
  const baseline = Object.fromEntries(strayDirs.map((d) => [d, fs.readdirSync(d).sort()]));
  fs.writeFileSync(path.join(hiveRoot, 'stray-baseline.json'), JSON.stringify(baseline, null, 2) + '\n');
  fs.mkdirSync(path.join(home, 'strayling'));

  return { home, scratch, hiveRoot, vault, strayDirs, held, cited };
}

function childBootstrap(t) {
  const dir = makeTempDir(t, 'md-standup-2421-child-');
  const file = path.join(dir, 'standup-scan-child.cjs');
  fs.writeFileSync(file, `require(${JSON.stringify(path.join(ROOT, 'test-support/load-ts.cjs'))})('src/main/standupScanChild.ts');\n`);
  return file;
}

test('the standup scan runs off the main thread over a hive-sized fixture', async (t) => {
  const fx = buildHive(t);
  const { runStandupScanOffMain } = loadTs('src/main/standupScan.ts');
  const script = childBootstrap(t);
  const rows = [];
  // A fork from Camp's large main process cost 27 ms in the 13:22 profile; a standup runs hundreds (git, find, du).
  let spawns = 0;
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function countedSpawn(...args) { spawns++; return spawn.apply(this, args); };
  t.after(() => { ChildProcess.prototype.spawn = spawn; });
  // Bound the main thread's own CPU time over the scan, not wall-clock loop lag: under a loaded
  // suite the OS deschedules this process and lag.max grows with no work on main. No single
  // stall can exceed the total CPU main spent, so total < STALL_REPORT_MS bounds every stall.
  const lag = monitorEventLoopDelay({ resolution: LAG_RESOLUTION_MS });
  lag.enable();
  const cpuBefore = process.threadCpuUsage();
  const result = await runStandupScanOffMain(
    { hiveRoot: fx.hiveRoot, registeredRepos: [fx.vault], scratchRoot: fx.scratch, home: fx.home, strayDirs: fx.strayDirs },
    (row) => rows.push(row),
    { script, execPath: process.execPath }
  );
  const cpu = process.threadCpuUsage(cpuBefore);
  lag.disable();
  ChildProcess.prototype.spawn = spawn;
  assert.equal(spawns, 1, 'main forks once, for the scan child; every git, find and du runs from the child');
  const mainCpuMs = (cpu.user + cpu.system) / US_PER_MS;
  const maxLagMs = lag.max / NS_PER_MS;
  assert.ok(mainCpuMs < STALL_REPORT_MS,
    `main spent ${mainCpuMs.toFixed(0)} ms of CPU during the scan (bound ${STALL_REPORT_MS} ms; worst loop lag ${maxLagMs.toFixed(0)} ms)`);

  assert.match(result.leftovers ?? '', /strayling/, 'the stray-file section comes back');
  assert.equal(result.cleanup, true, 'a stray file is something the Boss can act on');
  assert.match(result.head ?? '', /old-notes/, 'the holding report comes back');
  assert.match(result.head ?? '', /cited-old/, 'the vault citation was read in the child');
  assert.ok(rows.some((r) => r.kind === 'scratch-held' && r.from === fx.held), 'the held folder\'s log row reaches main');
  assert.ok(!rows.some((r) => r.kind === 'scratch-held' && r.from === fx.cited), 'a vault-cited folder is never held');
  assert.ok(fs.existsSync(fx.cited));
  assert.ok(!fs.existsSync(fx.held), 'the idle folder moved to holding');
});

test('a scan child that exits without a result rejects instead of hanging', async (t) => {
  const { runStandupScanOffMain } = loadTs('src/main/standupScan.ts');
  const dir = makeTempDir(t, 'md-standup-2421-exit-');
  const script = path.join(dir, 'exits.cjs');
  fs.writeFileSync(script, 'process.exit(0);\n');
  await assert.rejects(runStandupScanOffMain(
    { hiveRoot: dir, registeredRepos: [], scratchRoot: dir, home: dir, strayDirs: [] },
    () => {},
    { script, execPath: process.execPath }
  ));
});
