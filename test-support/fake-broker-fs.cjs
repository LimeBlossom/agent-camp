'use strict';
// In-memory stand-in for the fs subset the Unity broker uses (BrokerDisk). Paths are absolute POSIX strings; mtimes via utimesSync (default 0), symlinks via symlinkSync (lstat sees them, stat does not follow), recursive rmSync.
const path = require('node:path');

function enoent(op, p) { const e = new Error('ENOENT: no such file or directory, ' + op + " '" + p + "'"); e.code = 'ENOENT'; return e; }

function fakeBrokerFs(seed = {}) {
  const files = new Map();
  const dirs = new Set(['/']);
  const mtimes = new Map();
  const links = new Map();
  const mt = (k) => mtimes.get(k) ?? 0;
  const mkdirp = (d) => { for (let c = path.resolve(d); !dirs.has(c); c = path.dirname(c)) dirs.add(c); };
  const lstat = (p) => {
    const k = path.resolve(p);
    if (links.has(k)) return { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true, size: 0, mtimeMs: mt(k) };
    return stat(p);
  };
  const stat = (p) => {
    const k = path.resolve(p);
    if (dirs.has(k)) return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0, mtimeMs: mt(k) };
    if (files.has(k)) { const b = files.get(k); return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: Buffer.byteLength(b), mtimeMs: mt(k) }; }
    throw enoent('stat', p);
  };
  const fsx = {
    existsSync: (p) => files.has(path.resolve(p)) || dirs.has(path.resolve(p)) || links.has(path.resolve(p)),
    mkdirSync: (p) => { mkdirp(p); },
    writeFileSync: (p, data, o) => { const k = path.resolve(p); if (!dirs.has(path.dirname(k))) throw enoent('open', p); if (o && o.flag === 'wx' && files.has(k)) { const e = new Error("EEXIST: file already exists, open '" + p + "'"); e.code = 'EEXIST'; throw e; } files.set(k, String(data)); },
    readFileSync: (p, enc) => { const k = path.resolve(p); if (!files.has(k)) throw enoent('open', p); return enc ? files.get(k) : Buffer.from(files.get(k)); },
    readdirSync: (p, opts) => {
      const k = path.resolve(p); if (!dirs.has(k)) throw enoent('scandir', p);
      const out = new Set();
      for (const f of [...files.keys(), ...dirs, ...links.keys()]) if (f !== k && path.dirname(f) === k) out.add(path.basename(f));
      const names = [...out].sort();
      if (!opts || !opts.withFileTypes) return names;
      return names.map((name) => { const st = stat(path.join(k, name)); return { name, isFile: st.isFile, isDirectory: st.isDirectory, isSymbolicLink: () => false }; });
    },
    rmdirSync: (p) => {
      const k = path.resolve(p); if (!dirs.has(k)) throw enoent('rmdir', p);
      for (const f of [...files.keys(), ...dirs, ...links.keys()]) if (f !== k && path.dirname(f) === k) { const e = new Error("ENOTEMPTY: directory not empty, rmdir '" + p + "'"); e.code = 'ENOTEMPTY'; throw e; }
      dirs.delete(k);
    },
    statSync: stat, lstatSync: lstat,
    utimesSync: (p, _a, m) => { const k = path.resolve(p); if (!files.has(k) && !dirs.has(k) && !links.has(k)) throw enoent('utime', p); mtimes.set(k, Number(m) * 1000); },
    symlinkSync: (target, p) => { const k = path.resolve(p); mkdirp(path.dirname(k)); links.set(k, target); },
    rmSync: (p) => { const k = path.resolve(p); const under = (x) => x === k || x.startsWith(k + '/'); for (const x of [...files.keys()]) if (under(x)) files.delete(x); for (const x of [...links.keys()]) if (under(x)) links.delete(x); for (const x of [...dirs]) if (under(x)) dirs.delete(x); },
    realpathSync: (p) => { const k = path.resolve(p); if (links.has(k)) { const to = path.resolve(path.dirname(k), links.get(k)); stat(to); return to; } stat(p); return k; },
    renameSync: (a, b) => { const k = path.resolve(a); if (!files.has(k)) throw enoent('rename', a); files.set(path.resolve(b), files.get(k)); files.delete(k); },
    unlinkSync: (p) => { if (!files.delete(path.resolve(p))) throw enoent('unlink', p); },
    copyFileSync: (a, b) => { fsx.writeFileSync(b, fsx.readFileSync(a, 'utf8')); },
    accessSync: (p) => { stat(p); },
    openSync: () => 99, closeSync: () => {}, readSync: () => 0,
  };
  for (const [p, c] of Object.entries(seed)) { mkdirp(path.dirname(p)); files.set(path.resolve(p), c); }
  return { fs: fsx, files, dirs };
}
module.exports = { fakeBrokerFs };
