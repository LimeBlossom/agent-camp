'use strict';

/**
 * The pool-start floor with a holder that is busy elsewhere (card camp-free-branch-of-finished-step).
 *
 * What the tests expect of the code:
 *   hive.liveHolder(id)            the ledger card, as today
 *   hive.sessionCardOf(id)         the card the holder's session is on (sessionCardIds)
 *   worktreeGuard sessions()       the folder the session runs in
 *   hive.readProcs()               ProcEntry[] as agentJobs.readProcEntries gives them; [] when /proc cannot be read
 *   hive.workspaceOf(id).cwd       where a queued job with no cwd runs
 *   hive.sweepBranchReleases()     one pass over every branchRelease record; the pool pass calls it after liftBranchHeldWaits
 *   card.branchRelease             [{ holder, path?, since }]
 *   log row branch-release-dropped { card, holder }: a record dropped without freeing the branch
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');
const { logText } = require('./hive-log.cjs');
const base = require('./pool-start-floor.cjs');

const { git, headName, put, HiveManager } = base;
const { watchSessionFolders } = loadTs('src/main/worktreeGuard.ts');
const { JobRunner } = loadTs('src/main/jobRunner.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { poolClaimReleasePatch } = loadTs('src/main/poolWakeRetry.ts');

/** agentId -> { cwd, card, pid }; cwd may be a function, read each time the harness asks. */
const sessions = new Map();
const starting = new Set();
watchSessionFolders({
  sessions: () => [...sessions].map(([agentId, s]) => ({
    agentId, starting: starting.has(agentId), cwd: typeof s.cwd === 'function' ? s.cwd() : s.cwd, card: s.card, pid: s.pid
  })),
  starting: () => [...starting],
  scratchRoots: () => [process.env.MD_HIVE_SCRATCH_ROOT],
  log: () => {}
});

/** The pool-start floor plus one finished card, which a busy holder's session is on. */
async function busyFloor(t, opts) {
  const f = await base.floor(t, opts);
  const { hive, holder, worker } = f;
  f.clone = loadTs('src/main/cardClone.ts');
  f.other = 'other-' + f.id;
  hive.writeTasks([...hive.tasks().tasks, { id: f.other, title: 'Other', status: 'done', kind: 'code', project: 'TestProj', assignee: holder, dependsOn: [] }]);
  f.elsewhere = path.join(f.home, 'elsewhere');
  fs.mkdirSync(f.elsewhere);
  t.after(() => { for (const id of [holder, worker]) { sessions.delete(id); starting.delete(id); } });

  /** The holder is mid-turn: its session runs in cwd on card, as process pid; null for a session that has none to name. */
  f.busy = ({ cwd = f.elsewhere, card = f.other, pid = process.pid, h = hive } = {}) => {
    f.live.add(holder);
    f.turning.add(holder);
    sessions.set(holder, { cwd, card, pid: pid ?? undefined });
    if (card) h.sessionCardIds.set(holder, card); else h.sessionCardIds.delete(holder);
  };
  f.rest = () => f.turning.delete(holder);
  f.starting = (id, on) => (on ? starting.add(id) : starting.delete(id));
  f.noSession = () => sessions.delete(holder);
  f.workspace = (id, cwd) => hive.ensureAgent({ id, name: id, provider: 'claude', cwd });
  f.patch = (fields, h = hive) => assert.ok(h.patchTask(f.id, fields), 'the card takes the patch');
  /** The pool pass's work on branches, in its order. */
  f.pass = async (h = hive) => {
    await h.liftDirtyWaits();
    await h.liftBranchHeldWaits();
    await h.sweepBranchReleases?.();
  };
  f.rows = (kind) => logText(hive).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((r) => r.kind === kind && r.card === f.id);
  f.releases = (h = hive) => (f.card(h).branchRelease ?? []).map((r) => r.holder);
  /** Gives the card to who with no release record left by the move itself. */
  f.give = (who) => { f.set({ assignee: who, status: 'doing' }); f.patch({ branchRelease: undefined }); };
  /** The pool's claim plan over the board, with the worker free. */
  f.plan = () => planPoolClaim(hive.tasks().tasks, { workers: [{ id: worker, dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: ['TestProj'] }] });
  f.giveBack = () => f.patch({ ...poolClaimReleasePatch(), status: 'todo' });
  f.jobFile = (who, { running = false, id = 'j' } = {}) => path.join(f.hiveRoot, 'agents', who, 'job-requests', ...(running ? ['.running'] : []), id + '.json');
  /** A hand-written job request; body is an object or raw text. Returns its removal. */
  f.job = (who, body, at) => {
    const file = f.jobFile(who, at);
    put(path.dirname(file), path.basename(file), typeof body === 'string' ? body : JSON.stringify({ kind: 'command', command: ['true'], ...body }));
    return () => fs.unlinkSync(file);
  };
  /** Changes a fact while a park commits, from the commit hook: free before it, in use after. Returns its undo. */
  f.duringPark = (why, wt) => {
    const mark = path.join(f.home, 'entered');
    const job = f.jobFile(holder);
    const hook = path.join(f.repo, '.git', 'hooks', 'pre-commit');
    const turn = why === 'the turn enters the folder';
    f.busy({ cwd: () => (turn && fs.existsSync(mark) ? wt : f.elsewhere) });
    fs.mkdirSync(path.dirname(job), { recursive: true });
    put(path.dirname(hook), 'pre-commit', turn ? '#!/bin/sh\n: > "' + mark + '"\n' : '#!/bin/sh\necho \'' + JSON.stringify({ kind: 'command', command: ['true'], cwd: wt }) + '\' > "' + job + '"\n');
    fs.chmodSync(hook, 0o755);
    return () => { fs.rmSync(hook); fs.unlinkSync(turn ? mark : job); };
  };
  /** Holds the first park in its commit, from the commit hook; later commits pass. */
  f.holdPark = () => {
    const began = pipe(t);
    const hold = pipe(t);
    const hook = path.join(f.repo, '.git', 'hooks', 'pre-commit');
    const mark = path.join(f.home, 'held-once');
    put(path.dirname(hook), 'pre-commit', '#!/bin/sh\n[ -e "' + mark + '" ] && exit 0\n: > "' + mark + '"\necho up > "' + began + '"\nread x < "' + hold + '"\n');
    fs.chmodSync(hook, 0o755);
    return { held: () => fs.promises.readFile(began, 'utf8'), end: () => fs.promises.writeFile(hold, 'x\n') };
  };
  /** The real job runner over this hive, with no jail. */
  f.runner = (over = {}) => new JobRunner({
    hiveRoot: () => f.hiveRoot,
    agentCwd: (id) => hive.workspaceOf(id).cwd,
    wrap: (_id, argv) => ({ file: argv[0], args: argv.slice(1) }),
    card: () => null,
    activeCardsOf: () => [],
    jobStarted: () => true,
    jobResult: () => 'not-applied',
    notify: () => {},
    log: () => {},
    maxConcurrent: () => 4,
    ...over
  });
  return f;
}

/** A named pipe in a folder of its own; the cleanup lets go whoever is still blocked on it, then removes it. */
function pipe(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pipe-'));
  const file = path.join(dir, 'pipe');
  assert.equal(spawnSync('mkfifo', [file]).status, 0);
  t.after(() => {
    fs.closeSync(fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NONBLOCK));
    rmTree(dir);
  });
  return file;
}

/** A job command that says when it runs, then holds until told to end. */
function heldJob(t) {
  const began = pipe(t);
  const hold = pipe(t);
  return {
    began, hold,
    command: ['sh', '-c', 'echo up > "$1"; read x < "$2"', 'sh', began, hold],
    running: () => fs.promises.readFile(began, 'utf8'),
    end: () => fs.promises.writeFile(hold, 'x\n')
  };
}

/** A live process in cwd, with open (a file) held open when given. Returns its end. */
async function processIn(t, cwd, open) {
  const child = spawn('sh', ['-c', (open ? 'exec 3<"$1"; ' : '') + 'echo up; read x', 'sh', ...(open ? [open] : [])], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  const end = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const gone = once(child, 'exit');
    child.kill('SIGKILL');
    await gone;
  };
  t.after(end);
  await once(child.stdout, 'data');
  return end;
}

/** The start is refused with the branch still in wt and one typed wait on the card. */
async function assertRefused(f, wt, why = '') {
  await assert.rejects(f.start(), undefined, why + ': the start is refused');
  assert.equal(headName(wt), f.branch, why + ': the branch stays where it is');
  const w = f.card().branchHeldWait;
  assert.deepEqual([w?.holder, w?.path], [f.holder, wt], why + ': the card waits for that folder');
}

/** The wait ends on the next pass and the start takes the branch. */
async function assertFreed(f, wt, why = '') {
  await f.pass();
  assert.equal(f.card().branchHeldWait, undefined, why + ': the wait is over');
  const ctx = await f.start();
  assert.equal(headName(ctx.cwd), f.branch, why + ': the start has the branch');
  if (f.live.has(f.holder)) assert.equal(headName(wt), 'HEAD', why + ': the live holder keeps its folder, detached');
  return ctx;
}

/** Refused while the cause stands, free once it is gone: nothing else in the floor can be what refused it. */
async function heldOnlyBy(f, wt, end, why) {
  await assertRefused(f, wt, why);
  await end();
  await assertFreed(f, wt, why);
}

module.exports = { ...base, busyFloor, pipe, heldJob, processIn, assertRefused, assertFreed, heldOnlyBy, HiveManager, git };
