'use strict';
// Stand-ins for unshare, mount, setpriv, bwrap and Unity, for a box that may not mount an overlay (a hive jail).
// They follow the kernel where a caller could tell the difference: a lower folder is never written, a changed file is
// copied to the upper, a deleted one becomes a 0:0 device there, a folder deleted and made again hides its lower side
// with nothing listed in the upper, work/work has no permissions, and mnt/ is empty outside the namespace.
//
// Run as: node unity-overlay-tools.cjs <home> <tool> <args...>. Control files in <home>:
//   fail-mount   every mount fails while it exists
//   cut-output   the namespace's output loses its last line while it exists, with exit code 0
//   bwrap.jsonl  one line per bwrap start: its binds

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const lstat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
const stamp = (p) => { const s = fs.lstatSync(p, { bigint: true }); return s.ino + ':' + s.ctimeNs; };
const isWhiteout = (s) => s.isCharacterDevice() && s.rdev === 0;

/** Every entry under dir, parents first, relative. */
function walk(dir, rel = '', out = []) {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? rel + '/' + e.name : e.name;
    out.push(r);
    if (e.isDirectory()) walk(dir, r, out);
  }
  return out;
}
function empty(dir) {
  for (const n of fs.readdirSync(dir)) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
}
function copyEntry(from, to) {
  const s = fs.lstatSync(from);
  if (s.isDirectory()) { if (!lstat(to)?.isDirectory()) { fs.rmSync(to, { force: true }); fs.mkdirSync(to); } return; }
  fs.rmSync(to, { recursive: true, force: true });
  if (s.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(from), to); return; }
  fs.copyFileSync(from, to);
  fs.utimesSync(to, s.atime, s.mtime);
}
const opaqueFile = (m) => path.join(m.work, 'opaque.json');
const readOpaque = (m) => { try { return JSON.parse(fs.readFileSync(opaqueFile(m), 'utf8')); } catch { return []; } };

function options(text) {
  const at = {};
  for (const part of text.split(',')) { const i = part.indexOf('='); at[i < 0 ? part : part.slice(0, i)] = i < 0 ? true : part.slice(i + 1); }
  return at;
}

function mountOverlay(home, args) {
  if (fs.existsSync(path.join(home, 'fail-mount'))) throw new Error('mount: mnt: permission denied');
  const o = options(args[args.indexOf('-o') + 1]);
  const mnt = fs.realpathSync(args[args.length - 1]);
  const m = { mnt, lowers: o.lowerdir.split(':').map((d) => fs.realpathSync(d)), upper: fs.realpathSync(o.upperdir), work: fs.realpathSync(o.workdir) };
  for (const d of [...m.lowers, m.upper, m.work]) if (!fs.statSync(d).isDirectory()) throw new Error('mount: ' + d + ' is not a folder');
  if (!lstat(path.join(m.work, 'work'))) { fs.mkdirSync(path.join(m.work, 'work')); fs.chmodSync(path.join(m.work, 'work'), 0); }
  empty(mnt);
  const lower = new Set();
  for (const d of [...m.lowers].reverse()) for (const r of walk(d)) { copyEntry(path.join(d, r), path.join(mnt, r)); lower.add(r); }
  const opaque = readOpaque(m);
  for (const r of walk(m.upper)) {
    const from = path.join(m.upper, r);
    if (opaque.includes(r) || isWhiteout(fs.lstatSync(from))) fs.rmSync(path.join(mnt, r), { recursive: true, force: true });
    if (!isWhiteout(fs.lstatSync(from))) copyEntry(from, path.join(mnt, r));
  }
  m.lower = [...lower];
  m.seen = seen(mnt);
  const ns = process.env.OVL_NS;
  fs.writeFileSync(ns, JSON.stringify([...JSON.parse(fs.readFileSync(ns, 'utf8')), m]));
}
/** A folder keeps its number until it is deleted; a file's stamp also moves when it is written. */
const seen = (dir) => Object.fromEntries(walk(dir).map((r) => {
  const p = path.join(dir, r);
  return [r, lstat(p).isDirectory() ? 'dir:' + lstat(p).ino : stamp(p)];
}));

/** Writes what changed in each mounted view to its upper, as the kernel does at once. */
function flush(ns = process.env.OVL_NS) {
  if (!ns) return;
  const mounts = JSON.parse(fs.readFileSync(ns, 'utf8'));
  for (const m of mounts) {
    const now = seen(m.mnt);
    const lower = new Set(m.lower);
    const opaque = new Set(readOpaque(m));
    const under = (r, set) => { for (let p = path.dirname(r); p !== '.'; p = path.dirname(p)) if (set.has(p)) return true; return false; };
    for (const r of Object.keys(now)) {
      if (now[r] === m.seen[r]) continue;
      for (let i = r.indexOf('/'); i > 0; i = r.indexOf('/', i + 1)) copyEntry(path.join(m.mnt, r.slice(0, i)), path.join(m.upper, r.slice(0, i)));
      if (now[r].startsWith('dir:') && lower.has(r)) { fs.rmSync(path.join(m.upper, r), { recursive: true, force: true }); opaque.add(r); }
      copyEntry(path.join(m.mnt, r), path.join(m.upper, r));
    }
    for (const r of Object.keys(m.seen)) {
      if (now[r] !== undefined || (path.dirname(r) !== '.' && now[path.dirname(r)] === undefined)) continue;
      fs.rmSync(path.join(m.upper, r), { recursive: true, force: true });
      if (!lower.has(r) || under(r, opaque)) continue;
      for (let i = r.indexOf('/'); i > 0; i = r.indexOf('/', i + 1)) copyEntry(path.join(m.mnt, r.slice(0, i)), path.join(m.upper, r.slice(0, i)));
      execFileSync('mknod', [path.join(m.upper, r), 'c', '0', '0']);
    }
    fs.writeFileSync(opaqueFile(m), JSON.stringify([...opaque]));
    m.seen = now;
  }
  fs.writeFileSync(ns, JSON.stringify(mounts));
}

function relay(child, atEnd) {
  // The group gets the signal too; this process stays to unmount.
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => {});
  child.on('error', (e) => { console.error(String(e)); process.exit(127); });
  child.on('close', (code, signal) => { atEnd?.(); process.exitCode = signal ? 1 : code; });
}

function unshare(home, args) {
  let i = 0;
  while (args[i]?.startsWith('-')) i += args[i] === '--propagation' ? 2 : 1;
  if (args[i - 1] === '--') args.splice(i - 1, 1);
  fs.mkdirSync(path.join(home, 'ns'), { recursive: true });
  const ns = path.join(home, 'ns', process.pid + '.json');
  fs.writeFileSync(ns, '[]');
  const cut = fs.existsSync(path.join(home, 'cut-output'));
  const child = spawn(args[i], args.slice(i + 1), { stdio: ['inherit', cut ? 'pipe' : 'inherit', 'inherit'], env: { ...process.env, OVL_NS: ns } });
  let text = '';
  child.stdout?.on('data', (d) => { text += d; });
  relay(child, () => {
    flush(ns);
    for (const m of JSON.parse(fs.readFileSync(ns, 'utf8'))) empty(m.mnt);
    fs.rmSync(ns);
    if (cut) process.stdout.write(text.replace(/[^\n\0]+[\n\0]*$/, ''));
  });
}

function bwrap(home, args) {
  const binds = [];
  let i = 0;
  for (; i < args.length && args[i] !== '--'; i++) {
    if (!['--bind', '--ro-bind', '--dev-bind'].includes(args[i])) continue;
    const [src, dst] = [args[i + 1], args[i + 2]];
    if (!fs.existsSync(src)) { console.error("bwrap: Can't find source path " + src); process.exit(1); }
    binds.push({ src, dst, ro: args[i] === '--ro-bind' });
    i += 2;
  }
  fs.appendFileSync(path.join(home, 'bwrap.jsonl'), JSON.stringify(binds) + '\n');
  relay(spawn(args[i + 1], args.slice(i + 2), { stdio: 'inherit', env: { ...process.env, BWRAP_BINDS: JSON.stringify(binds) } }));
}

/** Where a path inside the sandbox is on this disk, and whether the sandbox may write it. Without binds (the real
 *  bwrap) a path is itself. */
function resolver() {
  const binds = process.env.BWRAP_BINDS ? JSON.parse(process.env.BWRAP_BINDS) : null;
  if (!binds) return (p) => ({ real: p, ro: false });
  const at = (p) => {
    const b = binds.filter((x) => x.dst === '/' || p === x.dst || p.startsWith(x.dst + '/')).pop();
    return { real: path.join(b.src, path.relative(b.dst, p)), ro: b.ro };
  };
  return function where(p, followLast = true) {
    const parts = p.split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length; i++) {
      cur += '/' + parts[i];
      const { real } = at(cur);
      if ((i < parts.length - 1 || followLast) && lstat(real)?.isSymbolicLink()) {
        return where(path.resolve(path.dirname(cur), fs.readlinkSync(real), ...parts.slice(i + 1)), followLast);
      }
    }
    return at(cur);
  };
}

/** What a test's Unity plan is given. Paths are relative to the project. */
function unityApi(home, args) {
  const project = args[args.indexOf('-projectPath') + 1];
  const log = args[args.indexOf('-logFile') + 1];
  const where = resolver();
  const read = (p) => where(path.join(project, p)).real;
  const write = (p, followLast = true) => {
    const w = where(path.join(project, p), followLast);
    if (w.ro) throw new Error('EROFS: read-only file system, ' + p);
    return w.real;
  };
  const u = {
    home, project, out: process.env.MD_UNITY_OUT, resultsDir: path.dirname(log),
    read: (p) => fs.readFileSync(read(p), 'utf8'),
    exists: (p) => fs.existsSync(read(p)),
    list: (p) => walk(read(p)).filter((r) => !lstat(path.join(read(p), r)).isDirectory()).sort(),
    /** In place: the file keeps its number, so a hardlink's other name changes too. */
    write: (p, text) => fs.writeFileSync(write(p), text),
    replace: (p, text) => { const to = write(p, false); fs.writeFileSync(to + '.tmp', text); fs.renameSync(to + '.tmp', to); },
    rm: (p) => fs.rmSync(write(p, false), { recursive: true }),
    mkdir: (p) => fs.mkdirSync(write(p)),
    save: (name, value) => fs.writeFileSync(path.join(process.env.MD_UNITY_OUT, name), JSON.stringify(value)),
    log: (text) => fs.appendFileSync(log, text + '\n'),
    exitLine: (code) => fs.appendFileSync(log, 'Application will exit with return code ' + code + '\n'),
    flush: () => flush(),
    layers: () => { try { return fs.readdirSync(path.join(home, 'scratch', 'md-private-assets')); } catch { return []; } },
    /** Tells the test a point is reached, and holds until it says go. */
    pause: async (name) => {
      flush();
      const pgid = Number(fs.readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')[2]);
      fs.writeFileSync(path.join(home, name + '.at.tmp'), String(pgid));
      fs.renameSync(path.join(home, name + '.at.tmp'), path.join(home, name + '.at'));
      await require('./wait.cjs').until(() => fs.existsSync(path.join(home, name + '.go')));
    }
  };
  return u;
}

async function unity(home, args) {
  const u = unityApi(home, args);
  u.log('log');
  const code = await require(path.join(home, 'unity-plan.cjs'))(u);
  process.exitCode = typeof code === 'number' ? code : 0;
}

/** Puts the stand-ins in dir and returns the folder to put first on PATH. */
function installOverlayTools(home) {
  const bin = path.join(home, 'tools');
  fs.mkdirSync(bin, { recursive: true });
  for (const tool of ['unshare', 'mount', 'setpriv']) wrapper(path.join(bin, tool), home, tool);
  return bin;
}
/** Puts the stand-ins first on PATH until the test ends. */
function useOverlayTools(t, home) {
  const was = process.env.PATH;
  process.env.PATH = installOverlayTools(home) + path.delimiter + was;
  t.after(() => { process.env.PATH = was; });
}
const quote = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
function wrapper(file, home, tool) {
  fs.writeFileSync(file, '#!/bin/sh\nexec ' + [process.execPath, __filename, home, tool].map(quote).join(' ') + ' "$@"\n', { mode: 0o755 });
}

module.exports = { useOverlayTools, wrapper, walk };

if (require.main === module) {
  const [home, tool, ...args] = process.argv.slice(2);
  try {
    if (tool === 'unshare') unshare(home, args);
    else if (tool === 'mount') mountOverlay(home, args);
    else if (tool === 'setpriv') { const i = args.findIndex((a) => !a.startsWith('-')); relay(spawn(args[i], args.slice(i + 1), { stdio: 'inherit' })); }
    else if (tool === 'bwrap') bwrap(home, args);
    else if (tool === 'unity') unity(home, args).catch((e) => { console.error(e); process.exitCode = 1; });
  } catch (e) { console.error(String(e.message ?? e)); process.exitCode = 32; }
}
