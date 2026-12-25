'use strict';
// node --require preload: the host's /proc lists no process, and every real /proc access, every kill of a pid
// this process did not spawn and every result reason written to the real disk is appended to $HIDE_HOST_PROC_RECORD.
// The kill also throws; the record is what a test asserts, because the broker swallows the throw.
const fs = require('node:fs');
const childProcess = require('node:child_process');

const record = process.env.HIDE_HOST_PROC_RECORD;
const append = fs.appendFileSync;
const note = (kind, detail) => append(record, JSON.stringify({ kind, detail: String(detail) }) + '\n');
const inProc = (p) => String(p) === '/proc' || String(p).startsWith('/proc/');
const enoent = (p) => Object.assign(new Error('ENOENT: hidden host /proc, ' + p), { code: 'ENOENT' });

const hide = (target, name, listing) => {
  const real = target[name];
  target[name] = function (p, ...rest) {
    if (!inProc(p)) return real.call(this, p, ...rest);
    note('proc', name + ' ' + p);
    if (/^\/proc\/\d+(\/|$)/.test(String(p))) throw enoent(p);
    const out = real.call(this, p, ...rest);
    return listing && String(p) === '/proc' ? out.filter((e) => !/^\d+$/.test(String(e.name ?? e))) : out;
  };
};
for (const name of ['readFileSync', 'statSync', 'lstatSync', 'openSync', 'readlinkSync', 'realpathSync', 'accessSync']) hide(fs, name);
hide(fs, 'readdirSync', true);

const writeFile = fs.writeFileSync;
fs.writeFileSync = function (p, data, ...rest) {
  const reason = /"reason": ?"([^"]*)"/.exec(String(data));
  if (reason) note('reason', reason[1]);
  return writeFile.call(this, p, data, ...rest);
};

const spawned = new Set();
for (const name of ['spawn', 'spawnSync']) {
  const real = childProcess[name];
  childProcess[name] = function (...args) {
    const child = real.apply(this, args);
    spawned.add(child.pid);
    return child;
  };
}
const kill = process.kill;
process.kill = function (pid, sig) {
  if (!spawned.has(Math.abs(pid))) {
    note('kill', pid + ' ' + (sig ?? 'SIGTERM'));
    throw Object.assign(new Error('ESRCH: kill of a pid this process did not spawn'), { code: 'ESRCH' });
  }
  return kill.call(process, pid, sig);
};
