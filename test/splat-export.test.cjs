'use strict';
// camp-gpu-splat-exports: request_job kind "splat" runs a SplatSprites strip export on the graphics card, in its
// own sandbox, one clip per step, so a stopped export continues. Agent jails keep no graphics device.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { liftConstructorArg } = require('../test-support/index-chunks.cjs');
const { liveJailSkip, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');

const { JobRunner, timeoutSecOf } = loadTs('src/main/jobRunner.ts');
const { fileJobRequest, requestJobTool } = loadTs('src/main/jobRequest.ts');
// Loaded on use, so each test fails on its own while the module does not exist.
const splat = () => loadTs('src/main/splatExport.ts');

/** Stands in for export.py: installs one strip and its unity.json entry, as points_monster does. */
const FAKE_EXPORT = [
  'import json, os',
  'def install(game, pose, clip):',
  '    root = f"{game}/Assets/StreamingAssets/FeltGoblins"',
  '    os.makedirs(f"{root}/{pose}/{clip}", exist_ok=True)',
  '    open(f"{root}/{pose}/{clip}/body.png", "w").write("strip")',
  '    man = json.load(open(f"{root}/unity.json"))',
  '    man["entries"] = [e for e in man["entries"] if (e["pose"], e["anim"]) != (pose, clip)] + [{"pose": pose, "anim": clip}]',
  '    json.dump(man, open(f"{root}/unity.json", "w"))'
].join('\n') + '\n';
/** A monster script: logs each clip it draws to <game>/drawn.log, and fails on a clip named in <game>/break. */
const FAKE_HARE = [
  'import os, sys',
  'import export',
  'out, game, clips = sys.argv[1], sys.argv[2], sys.argv[3:] or ["idle", "walk"]',
  'for c in clips:',
  '    open(f"{game}/drawn.log", "a").write(c + "\\n")',
  '    if os.path.exists(f"{game}/break") and open(f"{game}/break").read().strip() == c: sys.exit(5)',
  '    export.install(game, "hare", c)'
].join('\n') + '\n';

function floor(t) {
  const base = fs.mkdtempSync(path.join(jailFixtureRoot(), 'splat-'));
  t.after(() => rmTree(base));
  const root = path.join(base, 'hive');
  const cwd = path.join(base, 'game');
  const tool = path.join(cwd, 'Tools', 'SplatSprites');
  const agentDir = path.join(root, 'agents', 'a1');
  const queue = path.join(agentDir, 'job-requests');
  fs.mkdirSync(path.join(tool, 'tools'), { recursive: true });
  fs.mkdirSync(queue, { recursive: true });
  fs.mkdirSync(path.join(cwd, 'Assets/StreamingAssets/FeltGoblins'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'Assets/StreamingAssets/FeltGoblins/unity.json'), '{"entries":[]}');
  fs.writeFileSync(path.join(tool, 'render.sh'), '#!/bin/bash\n', { mode: 0o755 });
  fs.writeFileSync(path.join(tool, 'tools/export.py'), FAKE_EXPORT);
  fs.writeFileSync(path.join(tool, 'tools/hare.py'), FAKE_HARE);
  fs.writeFileSync(path.join(tool, 'tools/other.py'), 'print("no exporter here")\n');
  const stub = path.join(base, 'bwrap');
  fs.writeFileSync(stub, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const gpu = path.join(base, 'gpu0');
  fs.writeFileSync(gpu, '');
  const mail = [];
  const log = [];
  const state = { busy: null, wrapped: 0 };
  const make = (over = {}) => new JobRunner({
    hiveRoot: () => root,
    agentCwd: () => cwd,
    wrap: (_id, argv) => { state.wrapped++; return { file: argv[0], args: argv.slice(1) }; },
    card: () => null,
    activeCardsOf: () => [],
    jobStarted: () => true,
    jobResult: () => 'not-applied',
    notify: (_id, subject, body) => { mail.push({ subject, body }); },
    log: (e) => { log.push(e); },
    maxConcurrent: () => 4,
    splat: { agent: () => ({ cwd, extraDirs: [] }), busyReason: () => state.busy, bwrap: stub, gpuNodes: [gpu] },
    ...over
  });
  const file = (id, spec, agent = 'a1') => {
    const q = path.join(root, 'agents', agent, 'job-requests');
    fs.mkdirSync(q, { recursive: true });
    fs.writeFileSync(path.join(q, id + '.json'), JSON.stringify({ kind: 'splat', spec }));
  };
  const run = async (runner, id, spec) => {
    file(id, spec);
    await runner.tick();
    await runner.settled();
    return JSON.parse(fs.readFileSync(path.join(agentDir, 'job-results', id, 'result.json'), 'utf8'));
  };
  const drawn = () => { try { return fs.readFileSync(path.join(cwd, 'drawn.log'), 'utf8').trim().split('\n'); } catch { return []; } };
  return { base, root, cwd, tool, agentDir, queue, make, file, run, drawn, mail, log, state, gpu };
}
const HARE = (clips) => ({ script: 'tools/hare.py', clips });

test('request_job files a splat export with its spec and no command', (t) => {
  const f = floor(t);
  const r = fileJobRequest(f.agentDir, { kind: 'splat', cardId: 'c1', spec: HARE(['idle']) }, 7);
  assert.ok(r.ok, r.text);
  const req = JSON.parse(fs.readFileSync(path.join(f.queue, 'splat-7.json'), 'utf8'));
  assert.deepEqual(req, { cardId: 'c1', kind: 'splat', spec: HARE(['idle']) });
  assert.equal(fileJobRequest(f.agentDir, { kind: 'splat', command: ['bash'] }, 8).ok, false);
  const schema = requestJobTool().inputSchema;
  assert.ok(schema.properties.kind.enum.includes('splat'));
  assert.match(schema.properties.spec.description, /splat/);
});

test('each clip runs as its own step, and the worker hears how many were exported', async (t) => {
  const f = floor(t);
  const r = await f.run(f.make(), 's1', HARE(['idle', 'walk']));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(f.drawn(), ['idle', 'walk']);
  assert.match(r.reason, /2 of 2 clips/);
  assert.equal(f.state.wrapped, 0, 'a splat export never runs in the agent jail');
});

test('a failed export keeps its finished clips and the same request continues from the one that failed', async (t) => {
  const f = floor(t);
  fs.writeFileSync(path.join(f.cwd, 'break'), 'walk');
  const runner = f.make();
  const first = await f.run(runner, 's1', HARE(['idle', 'walk', 'hit']));
  assert.equal(first.ok, false);
  assert.match(first.reason, /1 of 3 clips/);
  fs.rmSync(path.join(f.cwd, 'break'));
  const second = await f.run(runner, 's2', HARE(['idle', 'walk', 'hit']));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(f.drawn(), ['idle', 'walk', 'walk', 'hit'], 'idle is not drawn twice');
});

test('a finished clip is drawn again once its script changed or its strip is gone', async (t) => {
  const f = floor(t);
  const runner = f.make();
  await f.run(runner, 's1', HARE(['idle']));
  fs.appendFileSync(path.join(f.tool, 'tools/hare.py'), '# changed\n');
  await f.run(runner, 's2', HARE(['idle']));
  assert.deepEqual(f.drawn(), ['idle', 'idle'], 'a changed script');
  fs.rmSync(path.join(f.cwd, 'Assets/StreamingAssets/FeltGoblins/hare'), { recursive: true });
  await f.run(runner, 's3', HARE(['idle']));
  assert.deepEqual(f.drawn(), ['idle', 'idle', 'idle'], 'a missing strip');
  fs.writeFileSync(path.join(f.cwd, 'Assets/StreamingAssets/FeltGoblins/unity.json'), '{"entries":[]}');
  await f.run(runner, 's4', HARE(['idle']));
  assert.equal(f.drawn().length, 4, 'a missing unity.json entry');
  await f.run(runner, 's5', HARE(['idle']));
  assert.equal(f.drawn().length, 4, 'nothing changed: nothing is drawn');
});

test('an export Camp stopped is queued again at the next start and draws only the clips left', async (t) => {
  const f = floor(t);
  const gate = path.join(f.cwd, 'walk-started');
  // walk announces itself, then blocks on a pipe nobody writes: only the kill ends it.
  spawnSync('mkfifo', [path.join(f.cwd, 'hold')]);
  const held = FAKE_HARE.replace('    export.install', '    if c == "walk" and os.path.exists(f"{game}/hold"): open(f"{game}/walk-started", "w").close(); open(f"{game}/hold").read()\n    export.install');
  fs.writeFileSync(path.join(f.tool, 'tools/hare.py'), held);
  const started = new Promise((resolve) => {
    const w = fs.watch(f.cwd, () => { if (fs.existsSync(gate)) { w.close(); resolve(); } });
  });
  const runner = f.make();
  f.file('s1', HARE(['idle', 'walk']));
  await runner.tick();
  await started;
  runner.killAll();
  await runner.settled();
  assert.ok(fs.existsSync(path.join(f.queue, '.running/s1.json')), 'the request still holds its card');
  assert.equal(f.mail.length, 0, 'a stop by Camp is not reported as a failure');
  fs.rmSync(path.join(f.cwd, 'hold'));
  const next = f.make();
  await next.recover();
  await next.tick();
  await next.settled();
  const r = JSON.parse(fs.readFileSync(path.join(f.agentDir, 'job-results/s1/result.json'), 'utf8'));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(f.drawn(), ['idle', 'walk', 'walk']);
});

test('only an export script of the requesting worktree is accepted', (t) => {
  const f = floor(t);
  const { planSplat } = splat();
  const agent = { cwd: f.cwd, extraDirs: [] };
  const bad = (spec, why) => { const p = planSplat(spec, agent); assert.equal(p.ok, false, JSON.stringify(spec)); assert.match(p.reason, why); };
  bad(undefined, /spec/);
  bad({ command: ['bash', '-c', 'id'] }, /script/);
  for (const script of ['bash', '/usr/bin/python3', '../hare.py', 'tools/../../x.py', 'render.sh', 'tools/hare.py; id', 'tools/test_hare.py']) bad({ script }, /script/);
  bad({ script: 'tools/missing.py' }, /does not exist/);
  bad({ script: 'tools/other.py' }, /export/);
  fs.symlinkSync('/etc/hostname', path.join(f.tool, 'tools/link.py'));
  bad({ script: 'tools/link.py' }, /regular file/);
  for (const clips of [['--help'], ['../x'], ['a b'], 'idle', [3], []]) bad({ script: 'tools/hare.py', clips }, /clips/);
  bad({ script: 'tools/export.py' }, /clips/);
  const outside = path.join(f.base, 'elsewhere');
  fs.cpSync(f.cwd, outside, { recursive: true });
  bad({ script: 'tools/hare.py', project: outside }, /outside/);
  assert.equal(planSplat({ script: 'tools/hare.py', clips: ['idle', 'body/slam'] }, agent).ok, true);
});

test('an export gets the full job limit by default, and no more than it', () => {
  assert.equal(timeoutSecOf({ kind: 'splat' }), 3600);
  assert.equal(timeoutSecOf({ kind: 'splat', timeoutSec: 9000 }), 3600);
  assert.equal(timeoutSecOf({ kind: 'splat', timeoutSec: 60 }), 60);
  assert.equal(timeoutSecOf({ kind: 'bake' }), 1800);
});

test('an export names its clips, and its script reads them, so a stopped one never starts over', async (t) => {
  const f = floor(t);
  const { planSplat } = splat();
  const agent = { cwd: f.cwd, extraDirs: [] };
  const all = planSplat({ script: 'tools/hare.py' }, agent);
  assert.equal(all.ok, false, 'no clips');
  assert.match(all.reason, /"clips"/);
  const filed = fileJobRequest(f.agentDir, { kind: 'splat', spec: { script: 'tools/hare.py' } }, 9);
  assert.equal(filed.ok, false, 'refused when it is filed');
  assert.match(filed.text, /clips/);
  // bull.py and others of the roster draw every clip whatever they are asked for.
  fs.writeFileSync(path.join(f.tool, 'tools/deaf.py'), FAKE_HARE.replace('sys.argv[3:] or ', ''));
  const r = await f.run(f.make(), 's1', { script: 'tools/deaf.py', clips: ['idle', 'walk'] });
  assert.equal(r.ok, false);
  assert.match(r.reason, /sys\.argv\[3\]/);
  assert.deepEqual(f.drawn(), []);
});

test('a whole pose that a stop left half drawn is refused, not drawn again from its first clip', async (t) => {
  const f = floor(t);
  const dragon = FAKE_HARE.replace('for c in clips:', 'for c in [c for a in clips for c in (["idle", "walk"] if a == "hare" else [a.split("/")[-1]])]:');
  fs.writeFileSync(path.join(f.tool, 'tools/hare.py'), dragon);
  fs.writeFileSync(path.join(f.cwd, 'break'), 'walk');
  const runner = f.make();
  assert.equal((await f.run(runner, 's1', HARE(['hare']))).ok, false);
  const again = await f.run(runner, 's2', HARE(['hare']));
  assert.equal(again.ok, false);
  assert.match(again.reason, /hare\/<clip>/);
  assert.deepEqual(f.drawn(), ['idle', 'walk']);
  fs.rmSync(path.join(f.cwd, 'break'));
  const named = await f.run(runner, 's3', HARE(['hare/walk']));
  assert.equal(named.ok, true, JSON.stringify(named));
});

test('links planted in the agent\'s results folder reach no other folder or file', async (t) => {
  const f = floor(t);
  const victim = path.join(f.base, 'victim');
  const kept = path.join(victim, 'keep.txt');
  fs.mkdirSync(victim);
  fs.writeFileSync(kept, 'mine');
  const untouched = (why) => {
    assert.deepEqual(fs.readdirSync(victim), ['keep.txt'], why);
    assert.equal(fs.readFileSync(kept, 'utf8'), 'mine', why);
  };
  const results = path.join(f.agentDir, 'job-results');
  const runner = f.make();
  const go = async (id) => { f.file(id, HARE(['idle'])); await runner.tick(); await runner.settled(); };

  fs.mkdirSync(path.join(results, 's1'), { recursive: true });
  fs.symlinkSync(victim, path.join(results, 's1/browser'));
  await go('s1');
  untouched('the browser folder');

  fs.symlinkSync(victim, path.join(results, 's2'));
  await go('s2');
  untouched('the job folder');

  for (const [id, name] of [['s3', 'output.log'], ['s4', 'result.json']]) {
    fs.mkdirSync(path.join(results, id));
    fs.symlinkSync(kept, path.join(results, id, name));
    await go(id);
    untouched(name);
  }

  fs.symlinkSync(kept, path.join(results, 'splat-progress.json.tmp'));
  fs.appendFileSync(path.join(f.tool, 'tools/hare.py'), '# changed\n');
  await go('s5');
  untouched('the progress file');

  fs.rmSync(results, { recursive: true });
  fs.symlinkSync(victim, results);
  await go('s6');
  untouched('the results root');
  assert.equal(f.mail.length, 6, 'every export was still reported');
});

test('a planted pipe or link in place of the progress file reads as no progress', async (t) => {
  const f = floor(t);
  const runner = f.make();
  const progress = path.join(f.agentDir, 'job-results', 'splat-progress.json');
  const copy = path.join(f.base, 'progress-copy.json');
  await f.run(runner, 's1', HARE(['idle']));
  assert.deepEqual(f.drawn(), ['idle']);

  // The pipe and the link both offer a true record, so a reader that takes either one skips the clip.
  fs.renameSync(progress, copy);
  assert.equal(spawnSync('mkfifo', [progress]).status, 0);
  const writer = spawn('sh', ['-c', 'cat "$1" > "$2"', 'sh', copy, progress], { stdio: 'ignore' });
  t.after(() => { writer.kill('SIGKILL'); });
  await f.run(runner, 's2', HARE(['idle']));
  assert.deepEqual(f.drawn(), ['idle', 'idle'], 'the pipe');
  assert.ok(fs.lstatSync(progress).isFile(), 'the finished clip is recorded in a file of its own');

  fs.renameSync(progress, copy);
  fs.symlinkSync(copy, progress);
  await f.run(runner, 's3', HARE(['idle']));
  assert.deepEqual(f.drawn(), ['idle', 'idle', 'idle'], 'the link');

  await f.run(runner, 's4', HARE(['idle']));
  assert.equal(f.drawn().length, 3, 'a real record still counts');
});

test('readPlain reads regular files only', (t) => {
  const { readPlain } = loadTs('src/main/workerFiles.ts');
  const f = floor(t);
  const pipe = path.join(f.base, 'pipe');
  assert.equal(spawnSync('mkfifo', [pipe]).status, 0);
  assert.throws(() => readPlain(pipe), /not a regular file/);
  assert.throws(() => readPlain('/dev/null'), /not a regular file/);
  assert.equal(readPlain(path.join(f.tool, 'render.sh')), '#!/bin/bash\n');
});

test('the export sandbox covers the home folders the agent jail hides, after every bind', (t) => {
  const f = floor(t);
  const home = path.join(f.base, 'home');
  const keys = path.join(f.base, 'keys');
  fs.mkdirSync(home);
  const was = process.env.HOME;
  t.after(() => { process.env.HOME = was; });
  process.env.HOME = home;
  const argv = () => splat().splatArgv({ project: f.cwd, tool: f.tool, script: 'tools/hare.py', clips: ['idle'] }, 'idle', f.base, []);
  assert.ok(!argv().includes(path.join(home, '.ssh')), 'bwrap cannot make a missing folder under a read-only /');
  fs.mkdirSync(keys);
  fs.symlinkSync(keys, path.join(home, '.ssh'));
  const options = argv().slice(0, argv().indexOf('--'));
  const at = options.indexOf(fs.realpathSync(keys));
  assert.equal(options[at - 1], '--tmpfs');
  assert.ok(at > Math.max(options.lastIndexOf('--bind'), options.lastIndexOf('--ro-bind')), 'no later bind shows it again');
});

test('a worktree swapped for another folder while a clip runs is not handed to the next clip', async (t) => {
  const f = floor(t);
  const other = path.join(f.base, 'other');
  // After idle: the worktree's path leads to a copy outside it, strips and all.
  fs.writeFileSync(path.join(f.tool, 'tools/hare.py'), FAKE_HARE + [
    'import shutil',
    'if clips == ["idle"]:',
    '    shutil.copytree(game, "' + other + '"); os.rename(game, game + "-moved"); os.symlink("' + other + '", game)'
  ].join('\n') + '\n');
  const r = await f.run(f.make(), 's1', HARE(['idle', 'walk']));
  assert.equal(r.ok, false);
  assert.match(r.reason, /changed/);
  assert.deepEqual(fs.readFileSync(path.join(other, 'drawn.log'), 'utf8').trim().split('\n'), ['idle']);
});

test('a script that exits clean without installing a strip fails its clip', async (t) => {
  const f = floor(t);
  fs.writeFileSync(path.join(f.tool, 'tools/idler.py'), 'import export, sys\nprint(sys.argv[3])\n');
  const r = await f.run(f.make(), 's1', { script: 'tools/idler.py', clips: ['idle'] });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no strip/);
});

test('a splat export waits for memory and for the one before it, while other jobs go on', async (t) => {
  const f = floor(t);
  const runner = f.make();
  f.state.busy = 'memory is tight';
  f.file('s1', HARE(['idle']));
  fs.writeFileSync(path.join(f.queue, 't1.json'), JSON.stringify({ kind: 'command', command: ['true'] }));
  await runner.tick();
  await runner.settled();
  assert.ok(fs.existsSync(path.join(f.queue, 's1.json')), 'held in the queue');
  assert.ok(fs.existsSync(path.join(f.queue, '.done/t1.json')), 'the job behind it ran');
  f.state.busy = null;
  f.file('s2', HARE(['walk']), 'a2');
  await runner.tick();
  const waiting = [path.join(f.queue, 's1.json'), path.join(f.root, 'agents/a2/job-requests/s2.json')].filter((p) => fs.existsSync(p));
  assert.equal(waiting.length, 1, 'one export at a time across the floor');
  await runner.settled();
});

test('with no graphics device the export is refused, never drawn in software', async (t) => {
  const f = floor(t);
  const runner = f.make();
  fs.rmSync(f.gpu);
  const r = await f.run(runner, 's1', HARE(['idle']));
  assert.equal(r.ok, false);
  assert.match(r.reason, /graphics/);
  assert.deepEqual(f.drawn(), []);
});

test('the real sandbox shows the graphics device and nothing of the desktop, network or other folders', { skip: liveJailSkip() }, async (t) => {
  const f = floor(t);
  // A device a fresh /dev does not have, standing in for the graphics card.
  const gpuNode = ['/dev/fuse', '/dev/rfkill', '/dev/loop-control'].find((d) => fs.existsSync(d));
  fs.writeFileSync(path.join(f.base, 'outside.txt'), 'before');
  fs.writeFileSync(path.join(f.tool, 'tools/probe.py'), [
    'import json, os, sys',
    'import export',
    'game = sys.argv[2]',
    'def can_write(p):',
    '    try: open(p, "a").close(); return True',
    '    except OSError: return False',
    'json.dump({"run": os.listdir("/run"), "x11": os.path.exists("/tmp/.X11-unix"), "display": os.environ.get("DISPLAY"),',
    '  "wayland": os.environ.get("WAYLAND_DISPLAY"), "secret": os.environ.get("SPLAT_TEST_SECRET"), "nets": os.listdir("/sys/class/net") and open("/proc/net/dev").read().count(":"),',
    '  "outside": can_write(' + JSON.stringify(path.join(f.base, 'outside.txt')) + '), "hive": can_write(' + JSON.stringify(path.join(f.root, 'x')) + '),',
    '  "gpu": os.path.exists(' + JSON.stringify(gpuNode) + '), "dev": sorted(n for n in os.listdir("/dev") if n.startswith(("dri", "nvidia")))}, open(f"{game}/probe.json", "w"))',
    'export.install(game, "hare", sys.argv[3])'
  ].join('\n') + '\n');
  process.env.SPLAT_TEST_SECRET = 'token';
  process.env.DISPLAY ??= ':0';
  t.after(() => { delete process.env.SPLAT_TEST_SECRET; });
  const runner = f.make({ splat: { agent: () => ({ cwd: f.cwd, extraDirs: [] }), busyReason: () => null, gpuNodes: [gpuNode] } });
  const r = await f.run(runner, 's1', { script: 'tools/probe.py', clips: ['idle'] });
  assert.equal(r.ok, true, JSON.stringify(r));
  const seen = JSON.parse(fs.readFileSync(path.join(f.cwd, 'probe.json'), 'utf8'));
  assert.deepEqual(seen, { run: [], x11: false, display: null, wayland: null, secret: null, nets: 1, outside: false, hive: false, gpu: true, dev: [] });
});

test('Camp gives exports the Unity memory gate, the Unity scope limits and only the agent\'s own folders', () => {
  const scoped = [];
  const { splat: wired } = liftConstructorArg('jobRunner', {
    inJobScope: () => null, killJobScope: () => {}, expandTilde: (p) => p, path, join: path.join,
    hiveScratchRoot: () => '/scratch',
    hive: { workspaceOf: (id) => (id === 'a1' ? { cwd: '/w/a1', extraDirs: ['/w/extra'] } : null) },
    unityBroker: { memoryBusyReason: () => 'memory is tight' },
    gamingModeMonitor: { isActive: () => true },
    inUnityScope: (unit, gaming, file, args) => { scoped.push({ unit, gaming }); return { file, args, scoped: true }; }
  });
  assert.equal(wired.busyReason(), 'memory is tight');
  assert.deepEqual(wired.agent('a1'), { cwd: '/w/a1', extraDirs: ['/w/extra', '/scratch/a1'] });
  assert.equal(wired.agent('gone'), null);
  wired.scope('camp-job-a1-s1', 'bwrap', []);
  assert.deepEqual(scoped, [{ unit: 'camp-job-a1-s1.scope', gaming: true }], 'the unit killJobScope kills');
});

test('the agent jail still gets no graphics device', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/agentJail.ts'), 'utf8');
  assert.doesNotMatch(src, /GPU_NODES|nvidia|\/dev\/dri/);
});
