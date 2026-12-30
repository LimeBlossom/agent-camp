'use strict';
// The cgroup and /proc files the broker reads about memory, as the kernel prints them.
const GIB = 1024 ** 3;
const MANAGER = '/user.slice/user-1000.slice/user@1000.service';
const ROOT = `/sys/fs/cgroup${MANAGER}`;

const pressure = (avg10, avg60 = avg10) =>
  `some avg10=${avg10.toFixed(2)} avg60=${avg60.toFixed(2)} avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`;

const missing = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });

/** A mutable cgroup tree. group(path, {avg10, avg60, gb, highGb}) adds or changes one; proc() adds a process. */
function fakeCgroup() {
  const groups = new Map();
  const procs = new Map();
  const group = (rel, { avg10 = 0, avg60 = avg10, gb = 1, highGb = 8 } = {}) => {
    const old = groups.get(rel);
    groups.set(rel, { avg10, avg60, gb, highGb, pids: old ? old.pids : [] });
  };
  const proc = (rel, pid, { pgrp = pid, gb = 0, cmd = 'sh' } = {}) => {
    groups.get(rel).pids.push(pid);
    procs.set(pid, { pgrp, gb, cmd });
  };
  const read = (p) => {
    if (p === '/proc/self/cgroup') return `0::${MANAGER}/app.slice/camp.scope\n`;
    const pm = /^\/proc\/(\d+)\/(stat|status|cmdline)$/.exec(p);
    if (pm) {
      const it = procs.get(Number(pm[1]));
      if (!it) throw missing(p);
      if (pm[2] === 'stat') return `${pm[1]} (a (b)) S 1 ${it.pgrp} ${it.pgrp} 0\n`;
      if (pm[2] === 'status') return `Name:\tx\nVmRSS:\t${Math.round(it.gb * 1024 * 1024)} kB\n`;
      return `${it.cmd.split(' ').join('\0')}\0`;
    }
    const at = p.lastIndexOf('/');
    const g = groups.get(p.slice(ROOT.length + 1, at));
    if (!g) throw missing(p);
    switch (p.slice(at + 1)) {
      case 'memory.pressure': return pressure(g.avg10, g.avg60);
      case 'memory.current': return `${Math.round(g.gb * GIB)}\n`;
      case 'memory.high': return `${g.highGb * GIB}\n`;
      case 'memory.max': return 'max\n';
      case 'cgroup.procs': return g.pids.map((n) => `${n}\n`).join('');
      default: throw missing(p);
    }
  };
  const list = (dir) => {
    const prefix = `${dir.slice(ROOT.length + 1)}/`;
    const names = [...groups.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
    if (!names.length && !groups.has(prefix.slice(0, -1))) throw missing(dir);
    return names;
  };
  return { io: { read, list }, group, proc, remove: (rel) => groups.delete(rel) };
}

module.exports = { fakeCgroup, pressure };
