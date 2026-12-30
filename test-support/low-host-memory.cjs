'use strict';
// Preload (node --require) that makes this host look short of memory: /proc/meminfo reports 1 GB MemAvailable and
// unity.slice a full one under high PSI. A test that lets UnityBroker read the real host signals then sees "memory is
// tight" on every start, so a broker test whose result depends on the box's free memory fails every time.
const fs = require('node:fs');

const LOW_MEMINFO = 'MemTotal:       67108864 kB\nMemFree:         1048576 kB\nMemAvailable:    1048576 kB\n';
const HIGH_PSI = 'some avg10=95.00 avg60=95.00 avg300=95.00 total=1\nfull avg10=90.00 avg60=90.00 avg300=90.00 total=1\n';
const FAKES = new Map([['/proc/meminfo', LOW_MEMINFO]]);
const UNITY_FAKES = new Map([['memory.pressure', HIGH_PSI], ['memory.current', '1024\n'], ['memory.high', '1024\n'], ['memory.max', 'max\n']]);
const UNITY_FILE = /^\/sys\/fs\/cgroup\/.*\/unity\.slice\/([^/]+)$/;

const realReadFileSync = fs.readFileSync;
fs.readFileSync = function readFileSync(file, ...rest) {
  const fake = typeof file === 'string' ? FAKES.get(file) ?? UNITY_FAKES.get(UNITY_FILE.exec(file)?.[1]) : undefined;
  if (fake === undefined) return realReadFileSync.call(this, file, ...rest);
  const encoding = typeof rest[0] === 'string' ? rest[0] : rest[0]?.encoding;
  return encoding ? fake : Buffer.from(fake);
};
