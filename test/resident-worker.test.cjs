require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createServer, request } = require('node:http');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const {
  LOCAL_MODEL,
  isResidentAgent,
  residentCompactionDecision,
  shouldTriggerResidentCompaction
} = loadTs('src/main/localEngine.ts');
const { startLocalInferenceProxy } = loadTs('src/main/localInferenceProxy.ts');
const { TodoNudger, deliverResidentTodoNudge, todoNudgeText } = loadTs('src/main/todoNudge.ts');
const { jailAllowsWorktreeGit, jailPlan } = loadTs('src/main/agentJail.ts');
const { LOCAL_CONTEXT_WINDOW, effectiveContextLimit, passesContextPressure } = loadTs('src/shared/contextPressure.ts');
const { allowCompactionDelivery } = loadTs('src/shared/providerAutomation.ts');
const { DEFAULT_CONTEXT_TRIGGER } = loadTs('src/shared/triggers.ts');

const root = join(__dirname, '..');

function unixPost(sock, path, body) {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify(body);
    const req = request({
      socketPath: sock,
      path,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(raw);
  });
}

function fakeScheduler() {
  const timers = new Map();
  let nextId = 1;
  return {
    scheduler: {
      set(fn, ms) {
        const id = nextId++;
        timers.set(id, { fn, ms });
        return id;
      },
      clear(id) {
        timers.delete(id);
      }
    },
    flushAll() {
      const pending = [...timers.entries()];
      timers.clear();
      for (const [, { fn }] of pending) fn();
    },
    size: () => timers.size
  };
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'init\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('isResidentAgent is an explicit per-agent opt-in', () => {
  assert.equal(isResidentAgent({}, 'turtwig-1'), false);
  assert.equal(isResidentAgent({ residentAgents: 'turtwig-1' }, 'turtwig-1'), false);
  assert.equal(isResidentAgent({ residentAgents: ['turtwig-1'] }, 'turtwig-1'), true);
  assert.equal(isResidentAgent({ residentAgents: ['turtwig-1'] }, 'bulbasaur-1'), false);
});

test('residentCompactionDecision gates resident workers on turn boundary, relay idle and no pending switch', () => {
  assert.equal(residentCompactionDecision({ resident: false, canCompact: false, inferenceInFlight: true, switching: true }), true,
    'non-resident workers retain existing compaction flow');
  assert.equal(residentCompactionDecision({ resident: true, canCompact: true, inferenceInFlight: false, switching: false }), true);
  assert.equal(residentCompactionDecision({ resident: true, canCompact: false, inferenceInFlight: false, switching: false }), false);
  assert.equal(residentCompactionDecision({ resident: true, canCompact: true, inferenceInFlight: true, switching: false }), false);
  assert.equal(residentCompactionDecision({ resident: true, canCompact: true, inferenceInFlight: false, switching: true }), false);
});

test('shouldTriggerResidentCompaction clamps triage-local and localOnly context window to 64K even when limit is unset or 200K/250K', () => {
  const rule = { ...DEFAULT_CONTEXT_TRIGGER.compact, enabled: true, minContextPct: 60 };
  const base = { resident: true, canCompact: true, inferenceInFlight: false, switching: false, model: LOCAL_MODEL, rule };

  assert.equal(effectiveContextLimit({ model: LOCAL_MODEL }), LOCAL_CONTEXT_WINDOW);
  assert.equal(effectiveContextLimit({ model: LOCAL_MODEL, contextLimit: 200_000 }), LOCAL_CONTEXT_WINDOW);
  assert.equal(effectiveContextLimit({ model: LOCAL_MODEL, contextLimit: 250_000 }), LOCAL_CONTEXT_WINDOW);
  assert.equal(effectiveContextLimit({ localOnly: true, contextLimit: 250_000 }), LOCAL_CONTEXT_WINDOW);
  assert.equal(effectiveContextLimit({ model: 'claude-sonnet-4-5', contextLimit: 200_000 }), 200_000);

  // Without passing contextLimit: 40K is ~61% of 64K and must trigger compaction.
  assert.equal(shouldTriggerResidentCompaction({ ...base, contextTokens: 40_000 }), true, 'unset contextLimit defaults to 64K');
  assert.equal(shouldTriggerResidentCompaction({ ...base, contextTokens: 30_000 }), false, '30K is below 60% of 64K');

  // With 200K or 250K reported by Claude Code (CLAUDE_CODE_AUTO_COMPACT_WINDOW=250000): must clamp to 64K.
  assert.equal(shouldTriggerResidentCompaction({ ...base, contextTokens: 40_000, contextLimit: 200_000 }), true, '200K reported limit clamped to 64K');
  assert.equal(shouldTriggerResidentCompaction({ ...base, contextTokens: 40_000, contextLimit: 250_000 }), true, '250K reported limit clamped to 64K');
  assert.equal(shouldTriggerResidentCompaction({ ...base, model: undefined, localOnly: true, contextTokens: 40_000, contextLimit: 250_000 }), true,
    'localOnly opt-in clamps to 64K even without model tag');

  // Shared passesContextPressure (also used by renderer useHive.ts): 40K triggers on triage-local, not on 200K hosted model.
  assert.equal(passesContextPressure({ contextTokens: 40_000, model: LOCAL_MODEL }, rule), true);
  assert.equal(passesContextPressure({ contextTokens: 40_000, liveModel: LOCAL_MODEL, contextLimit: 250_000 }, rule), true);
  assert.equal(passesContextPressure({ contextTokens: 40_000, localOnly: true, contextLimit: 200_000 }, rule), true);
  assert.equal(passesContextPressure({ contextTokens: 40_000, model: 'claude-sonnet-4-5', contextLimit: 200_000 }, rule), false);

  // Boundary & safety checks still hold.
  assert.equal(shouldTriggerResidentCompaction({ ...base, contextTokens: undefined }), false, 'unmeasured context does not compact');
  assert.equal(shouldTriggerResidentCompaction({ ...base, contextTokens: 0 }), false, 'zero tokens does not compact');
  assert.equal(shouldTriggerResidentCompaction({ ...base, contextTokens: 40_000, inferenceInFlight: true }), false, 'busy relay blocks compaction');
  assert.equal(shouldTriggerResidentCompaction({ ...base, contextTokens: 40_000, canCompact: false }), false, 'mid-turn blocks compaction');
  assert.equal(shouldTriggerResidentCompaction({ ...base, contextTokens: 40_000, rule: { ...rule, enabled: false } }), false, 'disabled rule stays off');
  assert.equal(shouldTriggerResidentCompaction({ ...base, resident: false, contextTokens: 40_000 }), false, 'normal workers are not triggered here');
});

test('local inference proxy tracks inFlight requests and integrates with TodoNudger.canCompact', async () => {
  let releaseUpstream;
  const upstreamReady = new Promise((resolve) => { releaseUpstream = resolve; });
  let upstreamHit;
  const hitPromise = new Promise((resolve) => { upstreamHit = resolve; });

  const upstream = createServer((req, res) => {
    upstreamHit(req.url);
    void upstreamReady.then(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', content: [] }));
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = upstream.address().port;
  const dir = mkdtempSync(join(tmpdir(), 'resident-proxy-'));
  const sock = join(dir, 'relay.sock');
  const proxy = await startLocalInferenceProxy(sock, new URL(`http://127.0.0.1:${port}`));
  const sched = fakeScheduler();
  const nudger = new TodoNudger({
    facts: () => ({ eligible: true, hasMail: false, cards: [], resident: true, canClose: false }),
    nudge: () => true,
    ignored: () => {},
    scheduler: sched.scheduler
  });
  const canCompact = (switching = false) => residentCompactionDecision({
    resident: true,
    canCompact: nudger.canCompact('turtwig'),
    inferenceInFlight: proxy.inFlight() > 0,
    switching
  });

  try {
    nudger.begin('turtwig', []);
    assert.equal(canCompact(), false, 'startup before first Stop cannot compact');
    nudger.noteHook('turtwig', 'Stop');
    assert.equal(proxy.inFlight(), 0);
    assert.equal(canCompact(), true, 'idle at Stop with idle relay can compact');
    assert.equal(canCompact(true), false, 'pending switch blocks compaction');

    const pending = unixPost(sock, '/v1/messages', {
      model: LOCAL_MODEL,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(await hitPromise, '/v1/messages');
    assert.equal(proxy.inFlight(), 1, 'active inference request is visible to compaction gate');
    assert.equal(canCompact(), false, 'active relay inference blocks hive:canCompact');

    const denied = await unixPost(sock, '/api/generate', { model: LOCAL_MODEL, keep_alive: -1 });
    assert.equal(denied.status, 403, 'native Ollama lease endpoints stay blocked');
    assert.equal(proxy.inFlight(), 1, 'rejected requests do not alter inFlight count');

    releaseUpstream();
    const reply = await pending;
    assert.equal(reply.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(proxy.inFlight(), 0, 'completed request clears inFlight');
    assert.equal(canCompact(), true, 'idle relay restores hive:canCompact');

    nudger.noteHook('turtwig', 'PreCompact');
    assert.equal(canCompact(), false, 'in-flight compaction blocks concurrent compaction');
    nudger.noteHook('turtwig', 'PostCompact');
    assert.equal(canCompact(), true, 'completed idle compaction restores boundary');
  } finally {
    proxy.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('allowCompactionDelivery fails closed when hiveCanCompact is missing, rejects, or returns false', async () => {
  assert.equal(await allowCompactionDelivery('NEXT CARD: do work', 'turtwig', undefined), true,
    'non-compaction messages pass through without calling hiveCanCompact');
  assert.equal(await allowCompactionDelivery('/compact keep handoff', 'turtwig', undefined), false,
    'undefined hiveCanCompact fails closed');
  assert.equal(await allowCompactionDelivery('/compact keep handoff', 'turtwig', async () => { throw new Error('ipc down'); }), false,
    'rejected hiveCanCompact fails closed');
  assert.equal(await allowCompactionDelivery('/compact keep handoff', 'turtwig', async () => false), false,
    'false hiveCanCompact holds delivery');
  assert.equal(await allowCompactionDelivery('/compact keep handoff', 'turtwig', async () => true), true,
    'true hiveCanCompact allows delivery');
});

test('async resident sendTodoNudge does not latch nudgedKey on failed/rejected prep and retries cleanly', async () => {
  const sched = fakeScheduler();
  const cards = [{ id: 'c2', status: 'todo', title: 'Next card' }];
  const sent = [];
  const ignored = [];
  let attempt = 0;
  let nudger;

  nudger = new TodoNudger({
    facts: () => ({ eligible: true, hasMail: false, cards, resident: true, canClose: false }),
    nudge: (agentId, list) => deliverResidentTodoNudge({
      agentId,
      cards: list,
      outboxDir: '/tmp/outbox',
      prepareCard: async () => {
        attempt += 1;
        if (attempt === 1) return { ok: false, error: 'dirty clone' };
        if (attempt === 2) throw new Error('transient git failure');
        return { ok: true, cwd: '/tmp/scratch/repo', branch: 'turtwig/c2' };
      },
      isAliveAndIdle: () => nudger.isIdle(agentId),
      sendNudge: (text) => { sent.push(text); return true; }
    }),
    ignored: (id, list) => ignored.push({ id, list }),
    scheduler: sched.scheduler
  });

  nudger.begin('turtwig', []);
  nudger.noteHook('turtwig', 'Stop');
  sched.flushAll(); // attempt 1 -> !prep.ok
  await flushMicrotasks();
  assert.equal(attempt, 1);
  assert.equal(sent.length, 0, 'failed prep sends no nudge');
  assert.equal(ignored.length, 0, 'failed prep never triggers ignored');
  assert.equal(sched.size(), 1, 'failed prep schedules retry instead of latching');

  sched.flushAll(); // attempt 2 -> rejects
  await flushMicrotasks();
  assert.equal(attempt, 2);
  assert.equal(sent.length, 0, 'rejected prep sends no nudge');
  assert.equal(ignored.length, 0, 'rejected prep never triggers ignored');
  assert.equal(sched.size(), 1, 'rejected prep schedules retry');

  sched.flushAll(); // attempt 3 -> succeeds
  await flushMicrotasks();
  assert.equal(attempt, 3);
  assert.equal(sent.length, 1, 'retry succeeds once prep is ok');
  assert.match(sent[0], /Prepared workspace: `\/tmp\/scratch\/repo` \(branch `turtwig\/c2`\)/);
  assert.equal(ignored.length, 0);
});

test('async resident sendTodoNudge drops nudge without latching on mid-await non-idle race and delivers on next Stop', async () => {
  const sched = fakeScheduler();
  const cards = [{ id: 'c3', status: 'todo', title: 'Raced card' }];
  const sent = [];
  const ignored = [];
  let resolvePrep;
  let prepCalls = 0;
  let nudger;

  nudger = new TodoNudger({
    facts: () => ({ eligible: true, hasMail: false, cards, resident: true, canClose: false }),
    nudge: (agentId, list) => deliverResidentTodoNudge({
      agentId,
      cards: list,
      outboxDir: '/tmp/outbox',
      prepareCard: () => {
        prepCalls += 1;
        if (prepCalls === 1) return new Promise((resolve) => { resolvePrep = resolve; });
        return Promise.resolve({ ok: true, cwd: '/tmp/scratch/repo', branch: 'turtwig/c3' });
      },
      isAliveAndIdle: () => nudger.isIdle(agentId),
      sendNudge: (text) => { sent.push(text); return true; }
    }),
    ignored: (id, list) => ignored.push({ id, list }),
    scheduler: sched.scheduler
  });

  nudger.begin('turtwig', []);
  nudger.noteHook('turtwig', 'Stop');
  sched.flushAll(); // starts attempt 1 (pending)
  assert.equal(prepCalls, 1);

  // Duplicate cardsChanged while prep is in flight must not launch a second prep or fire ignored.
  nudger.cardsChanged();
  assert.equal(prepCalls, 1);
  assert.equal(ignored.length, 0);

  // Agent becomes active mid-await (e.g. mail/user input).
  nudger.noteHook('turtwig', 'UserPromptSubmit');
  resolvePrep({ ok: true, cwd: '/tmp/scratch/repo', branch: 'turtwig/c3' });
  await flushMicrotasks();
  assert.equal(sent.length, 0, 'non-idle agent must not receive dropped nudge');
  assert.equal(ignored.length, 0, 'dropped nudge must not trigger ignored');

  // Next Stop must still nudge because nudgedKey was not latched on the dropped delivery.
  nudger.noteHook('turtwig', 'Stop');
  sched.flushAll();
  await flushMicrotasks();
  assert.equal(prepCalls, 2);
  assert.equal(sent.length, 1, 'subsequent Stop delivers nudge cleanly');
  assert.equal(ignored.length, 0);
});

test('cross-repo resident card outside live jail git mounts falls back to clean remount restart instead of nudging', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'resident-jail-git-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const home = join(tmp, 'home');
  const hiveRoot = join(tmp, 'hive');
  const agentDir = join(hiveRoot, 'agents', 'turtwig');
  const scratchRoot = join(tmp, 'scratch');
  const scratch = join(scratchRoot, 'turtwig');
  const runtimeDir = join(tmp, 'runtime');
  const repoA = join(tmp, 'repos', 'repo-a');
  const repoB = join(tmp, 'repos', 'repo-b');
  for (const d of [home, agentDir, scratch, runtimeDir]) mkdirSync(d, { recursive: true });
  initGitRepo(repoA);
  initGitRepo(repoB);

  const wtA = join(scratch, 'repo-a-Turtwig');
  const wtB = join(scratch, 'repo-b-Turtwig');
  execFileSync('git', ['worktree', 'add', '-b', 'turtwig/c1', wtA], { cwd: repoA, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '-b', 'turtwig/c2', wtB], { cwd: repoB, stdio: 'ignore' });

  const built = jailPlan({
    provider: 'claude',
    agentId: 'turtwig',
    home,
    agentDir,
    hiveRoot,
    scratchRoot,
    cwd: wtA,
    extraWritable: [],
    runtimeDirs: [runtimeDir],
    mainTrees: [repoA]
  });
  assert.equal(built.ok, true);

  assert.equal(jailAllowsWorktreeGit(built.plan, wtA), true, 'spawn-time/default repo git dir is mounted writable');
  assert.equal(jailAllowsWorktreeGit(built.plan, wtB), false, 'other repo git dir is NOT mounted writable in live jail');
  assert.equal(jailAllowsWorktreeGit(undefined, wtB), true, 'unjailed session needs no remount');

  const sched = fakeScheduler();
  const sent = [];
  const remounted = [];
  const ignored = [];
  let nudger;
  nudger = new TodoNudger({
    facts: () => ({ eligible: true, hasMail: false, cards: [{ id: 'c2', status: 'todo', title: 'Repo B card' }], resident: true, canClose: false }),
    nudge: (agentId, list) => deliverResidentTodoNudge({
      agentId,
      cards: list,
      outboxDir: '/tmp/outbox',
      prepareCard: async () => ({ ok: true, cwd: wtB, branch: 'turtwig/c2' }),
      isAliveAndIdle: () => nudger.isIdle(agentId),
      jailAllowsCwd: (cwd) => jailAllowsWorktreeGit(built.plan, cwd),
      remountRestart: (cwd) => { remounted.push(cwd); },
      sendNudge: (text) => { sent.push(text); return true; }
    }),
    ignored: (id, list) => ignored.push({ id, list }),
    scheduler: sched.scheduler
  });

  nudger.begin('turtwig', ['c1'], []);
  nudger.noteHook('turtwig', 'Stop');
  sched.flushAll();
  await flushMicrotasks();

  assert.deepEqual(remounted, [wtB], 'cross-repo card triggers clean remount restart');
  assert.equal(sent.length, 0, 'never nudges into a worktree with read-only .git');
  assert.equal(ignored.length, 0);
});

test('the resident nudge carries the note on the card\'s other branches', async () => {
  const sent = [];
  await deliverResidentTodoNudge({
    agentId: 'turtwig',
    cards: [{ id: 'c2', status: 'todo', title: 'Next card' }],
    outboxDir: '/tmp/outbox',
    prepareCard: async () => ({ ok: true, cwd: '/tmp/scratch/repo', branch: 'turtwig/c2', branchNote: 'OTHER BRANCHES OF THIS CARD: beta/c2' }),
    isAliveAndIdle: () => true,
    sendNudge: (text) => { sent.push(text); return true; }
  });
  assert.match(sent[0], /OTHER BRANCHES OF THIS CARD: beta\/c2/);
});

test('todoNudgeText reflects resident session semantics and prepared workspace when opted in', () => {
  const normal = todoNudgeText([{ id: 'c1', status: 'todo', title: 'Normal card' }], '/tmp/outbox');
  assert.match(normal, /each card starts in its own fresh session/);

  const resident = todoNudgeText(
    [{ id: 'c2', status: 'todo', title: 'Resident card' }],
    '/tmp/outbox',
    { resident: true, workdir: '/tmp/scratch/repo', branch: 'turtwig/c2' }
  );
  assert.doesNotMatch(resident, /each card starts in its own fresh session/);
  assert.match(resident, /resident session stays warm across cards and compacts in place/);
  assert.match(resident, /Prepared workspace: `\/tmp\/scratch\/repo` \(branch `turtwig\/c2`\)/);
});

test('main, preload and renderer wire resident residency, fail-closed compaction gate and card prep', () => {
  const mainSrc = indexSource();
  const preloadSrc = readFileSync(join(root, 'src/preload/index.ts'), 'utf8');
  const useHiveSrc = readFileSync(join(root, 'src/renderer/src/hooks/useHive.ts'), 'utf8');
  const docsSrc = readFileSync(join(root, 'docs/per-card-sessions.md'), 'utf8');

  assert.match(mainSrc, /const resident = isResidentAgent\(readConfig\(\), agentId\);/);
  assert.match(mainSrc, /canClose: !!ptyId && !liveWorkers\.has\(ptyId\) && !keepRunningIds\(\)\.has\(agentId\) && !resident/);
  assert.match(mainSrc, /ipcMain\.handle\('hive:canCompact'/);
  assert.match(mainSrc, /maybeTriggerResidentCompaction\(agentId\)/);
  assert.match(mainSrc, /deliverResidentTodoNudge\(/);
  assert.match(mainSrc, /jailAllowsWorktreeGit\(/);
  assert.match(preloadSrc, /hiveCanCompact:/);
  assert.match(useHiveSrc, /allowCompactionDelivery\(text, target\.id, window\.cth\.hiveCanCompact\)/);
  assert.match(useHiveSrc, /allowCompactionDelivery\(command, a\.id, window\.cth\.hiveCanCompact\)/);
  assert.match(useHiveSrc, /passesContextPressure\(\{ \.\.\.a, localOnly \}, rule\)/);
  assert.match(useHiveSrc, /compactUsed: used, forPtyId: a\.ptyId/);
  assert.match(docsSrc, /Resident workers \(Turtwig\)/);
});
