'use strict';
// A main checkout with gitignored art, a worktree of it, and a broker whose Unity does what each test's plan says.
// Run as a program it is a Camp of its own, so a test can kill it with a run in flight.

const { withFixedMemory } = require('./unity-broker-mem.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');
const { until } = require('./wait.cjs');
const { useOverlayTools, wrapper, walk } = require('./unity-overlay-tools.cjs');

const FOLDERS = ['Assets/Pack', 'Assets/Empty', 'Assets/Half'];
/** Ignored by git in the main checkout. Outside is listed nowhere; the Mixed files are loose, each with a tracked .meta. */
const ART = [
  'Assets/Pack/dead/x.asset', 'Assets/Pack/edit.meta', 'Assets/Pack/keep.asset', 'Assets/Pack/redo/old.asset',
  'Assets/Pack/sub/deleted.asset', 'Assets/Pack/sub/replaced.asset',
  'Assets/Half/gap.asset', 'Assets/Half/sub/deep.asset',
  'Assets/Outside/o.asset',
  'Assets/Mixed/art.asset', 'Assets/Mixed/still.asset'
];
const TRACKED = ['Assets/Half/own.txt', 'Assets/Mixed/code.txt', 'Assets/Mixed/art.asset.meta', 'Assets/Mixed/still.asset.meta'];
const IGNORE = '/Library/\n/Temp/\n/Assets/Pack/\n/Assets/Empty/\n/Assets/Outside/\n/Assets/Half/**/*.asset\n/Assets/Mixed/*.asset\n';

/** Writes in place, replaces, deletes a file and a folder, deletes a folder and makes it again, and adds nested files. */
const BAKE = (u) => {
  u.save('seen.json', u.list('Assets/Pack'));
  u.write('Assets/Pack/edit.meta', 'rewritten');
  u.replace('Assets/Pack/sub/replaced.asset', 'other');
  u.rm('Assets/Pack/sub/deleted.asset');
  u.rm('Assets/Pack/dead');
  u.rm('Assets/Pack/redo');
  u.mkdir('Assets/Pack/redo');
  u.write('Assets/Pack/redo/new.asset', 'new');
  u.mkdir('Assets/Pack/new');
  u.mkdir('Assets/Pack/new/deep');
  u.write('Assets/Pack/new/deep/bake.asset', 'bake');
  u.write('Assets/Empty/bake.asset', 'bake');
};
const BAKED = {
  'Assets/Empty/bake.asset': 'bake',
  'Assets/Pack/edit.meta': 'rewritten',
  'Assets/Pack/new/deep/bake.asset': 'bake',
  'Assets/Pack/redo/new.asset': 'new',
  'Assets/Pack/sub/replaced.asset': 'other'
};
const DELETED = ['Assets/Pack/dead/x.asset', 'Assets/Pack/redo/old.asset', 'Assets/Pack/sub/deleted.asset'];

const files = (dir) => walk(dir).filter((r) => !fs.lstatSync(path.join(dir, r)).isDirectory()).sort();
const snapshot = (dir) => files(path.join(dir, 'Assets')).map((f) => {
  const full = path.join(dir, 'Assets', f);
  return { f, text: fs.readFileSync(full, 'utf8'), mtimeMs: fs.statSync(full).mtimeMs };
});
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };

const at = (home) => ({
  hive: path.join(home, 'hive'), ws: path.join(home, 'ws'), scratch: path.join(home, 'scratch'),
  main: path.join(home, 'ws', 'Main'), clone: path.join(home, 'ws', 'Clone')
});

function makeBroker(home, over = {}) {
  const { UnityBroker } = loadTs('src/main/unityBroker.ts');
  const p = at(home);
  const notes = [];
  const logs = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => p.hive,
    agent: (id) => (id === 'a1' ? { unity: true, cwd: p.ws, extraDirs: [] } : null),
    notify: (id, subject, body) => notes.push({ id, subject, body }),
    log: (e) => logs.push(e),
    resultsRoot: () => p.scratch,
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: path.join(home, 'bwrap'),
    home: path.join(home, 'userhome'),
    wrapUnityScope: (unit, gaming, file, args) => ({ file, args, scoped: false }),
    killGraceSec: 1,
    agentCooldownSec: () => 0,
    stallMinutes: () => 0,
    unityProcesses: () => [],
    packageCacheSource: () => null,
    sharedLibraryRefreshDays: () => 0,
    gitignoredAssets: () => ({ source: p.main, folders: FOLDERS }),
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    ...over
  }));
  return { broker, notes, logs };
}

const DOORS = {
  agent: { queue: (p) => path.join(p.hive, 'agents', 'a1', 'unity-requests'), results: (p) => path.join(p.scratch, 'a1', 'unity-results'), handle: (b, f) => b.handle('a1', f) },
  gate: { queue: (p) => path.join(p.hive, 'unity-preflight', 'requests'), results: (p) => path.join(p.hive, 'unity-preflight', 'results'), handle: (b, f) => b.handlePreflight(f) }
};
function submit(home, broker, door, reqId, project, body = {}) {
  const f = path.join(DOORS[door].queue(at(home)), reqId + '.json');
  fs.writeFileSync(f, JSON.stringify({ project, args: ['-quit'], ...body }));
  return DOORS[door].handle(broker, f);
}

/** Calls hook(dest, rename) in place of every rename onto a private-assets name. */
function onHandoverRename(hook) {
  const undo = [];
  const patch = (obj, name, wrap) => { const real = obj[name]; obj[name] = wrap(real); undo.push(() => { obj[name] = real; }); };
  const ours = (dest) => /^private-assets(-\d+)?$/.test(path.basename(String(dest)));
  const rename = fs.renameSync;
  patch(fs, 'renameSync', (real) => (a, b) => (ours(b) ? hook(b, () => rename(a, b)) : real(a, b)));
  patch(fs.promises, 'rename', (real) => async (a, b) => (ours(b) ? hook(b, () => rename(a, b)) : real(a, b)));
  return () => undo.forEach((f) => f());
}

function rig(t, { real = false, folders = FOLDERS, noAssetSetting = false, broker: over = {} } = {}) {
  const base = real ? require('./jail-test-env.cjs').jailFixtureRoot() : os.tmpdir();
  const home = fs.realpathSync(fs.mkdtempSync(path.join(base, 'unity-private-')));
  const p = at(home);
  const groups = [];
  const runs = [];
  t.after(async () => {
    // A test that failed at a pause leaves its Unity waiting for a go that never comes.
    for (const f of fs.readdirSync(home).filter((n) => n.endsWith('.at'))) groups.push(Number(fs.readFileSync(path.join(home, f), 'utf8')));
    for (const g of groups) if (groupAlive(g)) process.kill(-g, 'SIGKILL');
    await Promise.allSettled(runs); // the broker writes a result after Unity ends
    spawnSync('chmod', ['-R', 'u+rwX', home]);
    rmTree(home);
  });
  for (const d of Object.values(DOORS)) fs.mkdirSync(d.queue(p), { recursive: true });
  const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' });
  put(p.main, '.gitignore', IGNORE);
  put(p.main, 'ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 6000.3.11f1\n');
  for (const f of TRACKED) put(p.main, f, 'tracked ' + path.basename(f));
  git(p.main, 'init', '-q');
  git(p.main, 'add', '.');
  git(p.main, 'commit', '-qm', 'init');
  git(p.main, 'worktree', 'add', '-q', '--detach', p.clone);
  const old = new Date('2026-12-01T00:00:00Z');
  for (const f of ART) { put(p.main, f, 'main ' + f); fs.utimesSync(path.join(p.main, f), old, old); }
  fs.mkdirSync(path.join(p.main, 'Assets', 'Empty'));

  const unity = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(unity), { recursive: true });
  wrapper(unity, home, 'unity');
  if (real) fs.symlinkSync('/usr/bin/bwrap', path.join(home, 'bwrap'));
  else {
    wrapper(path.join(home, 'bwrap'), home, 'bwrap');
    useOverlayTools(t, home);
  }

  const deps = { ...(noAssetSetting ? { gitignoredAssets: () => null } : { gitignoredAssets: () => ({ source: p.main, folders }) }), ...over };
  const h = {
    home, ...p, files, snapshot, git,
    ...makeBroker(home, deps),
    /** What Unity does. pause: hold once done until the test says go. exit: the exit line it logs. code: its exit code. */
    plan(steps, { pause = false, exit, code = 0 } = {}) {
      fs.writeFileSync(path.join(home, 'unity-plan.cjs'), 'const steps = ' + steps + ';\nmodule.exports = async (u) => {\n' +
        '  u.save("layers.json", u.layers());\n  const done = await steps(u);\n' +
        (pause ? '  await u.pause("baked");\n' : '') + (exit === undefined ? '' : '  u.exitLine(' + exit + ');\n') +
        '  return done ?? ' + code + ';\n};\n');
    },
    run: (door, project = p.clone, reqId = 'r1', body = {}) => { const out = submit(home, h.broker, door, reqId, project, body); runs.push(out); return out; },
    results: (door, reqId = 'r1') => path.join(DOORS[door].results(p), reqId),
    result: (door, reqId = 'r1') => { try { return JSON.parse(fs.readFileSync(path.join(DOORS[door].results(p), reqId, 'result.json'), 'utf8')); } catch { return null; } },
    layersRoot: path.join(p.scratch, 'md-private-assets'),
    /** The layer folders on disk. */
    layers: () => { try { return fs.readdirSync(h.layersRoot); } catch { return []; } },
    /** How many layers there were while Unity ran. */
    layersDuring: (door, reqId = 'r1') => JSON.parse(fs.readFileSync(path.join(DOORS[door].results(p), reqId, 'layers.json'), 'utf8')).length,
    paused: async (name = 'baked') => { await until(() => fs.existsSync(path.join(home, name + '.at'))); return Number(fs.readFileSync(path.join(home, name + '.at'), 'utf8')); },
    go: (name = 'baked') => fs.writeFileSync(path.join(home, name + '.go'), ''),
    binds: () => fs.readFileSync(path.join(home, 'bwrap.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    restart: (more = {}) => { Object.assign(h, makeBroker(home, { ...deps, ...more })); },
    async tickUntil(cond) { await until(async () => { await h.broker.tick(); return cond(); }); },
    /** Starts a run in a Camp of its own and kills that Camp: at the plan's pause, or before or after the handover's
     *  rename. The run lives on in the first case; finish() lets it end. */
    async crash(door, { atRename = '', project = p.clone, reqId = 'r1' } = {}) {
      const camp = spawn(process.execPath, [__filename, home, door, reqId, project, atRename, JSON.stringify({ folders, noAssetSetting })], { stdio: ['ignore', 'pipe', 'pipe'] });
      let said = '';
      for (const s of [camp.stdout, camp.stderr]) s.on('data', (d) => { said += d; });
      const ended = new Promise((r) => camp.once('close', (code, signal) => r(signal)));
      if (atRename) {
        assert.equal(await ended, 'SIGKILL', 'the run ended without a handover rename: ' + said);
        return { finish: async () => {}, kill: async () => {} };
      }
      await until(() => fs.existsSync(path.join(home, 'baked.at')) || camp.exitCode !== null);
      assert.equal(camp.exitCode, null, said);
      const pgid = await h.paused();
      groups.push(pgid);
      camp.kill('SIGKILL');
      await ended;
      return { finish: async () => { h.go(); await until(() => !groupAlive(pgid)); }, pgid };
    }
  };
  return h;
}

/** What a finished run handed over: { path: text }, without the deletion list. */
function handedOver(dir) {
  assert.ok(dir && fs.existsSync(dir), 'nothing was handed over at ' + dir);
  return Object.fromEntries(files(dir).filter((f) => f !== 'deleted-files.txt').map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
}
/** The paths in deleted-files.txt, or null when there is none. */
function deletedFiles(dir) {
  try { return fs.readFileSync(path.join(dir, 'deleted-files.txt'), 'utf8').split('\n').filter(Boolean).sort(); } catch { return null; }
}

module.exports = { rig, BAKE, BAKED, DELETED, ART, FOLDERS, handedOver, deletedFiles, onHandoverRename, put, files, snapshot };

if (require.main === module) {
  const [home, door, reqId, project, atRename, options] = process.argv.slice(2);
  const die = () => { process.kill(process.pid, 'SIGKILL'); };
  if (atRename) onHandoverRename((dest, rename) => { if (atRename === 'after') rename(); die(); });
  const { folders, noAssetSetting } = JSON.parse(options);
  const { broker } = makeBroker(home, { gitignoredAssets: () => (noAssetSetting ? null : { source: at(home).main, folders }) });
  submit(home, broker, door, reqId, project).then((out) => { console.log(JSON.stringify(out)); process.exit(0); });
}
