'use strict';
// A fake disk for the broker tests that used a real temp dir: installs an in-memory fs under the broker and the
// asset-mount module (git answers "not a repository"), and stamps every write with the test's clock so queued
// request files are not stale (the fake fs starts files at mtime 0). Restored when the test ends.
const loadTs = require('./load-ts.cjs');
const { fakeBrokerFs } = require('./fake-broker-fs.cjs');
const { setBrokerOs } = loadTs('src/main/unityBroker.ts');
const { setAssetMountsOs } = loadTs('src/main/unityAssetMounts.ts');

function installFakeDisk(t, stampMs) {
  const disk = fakeBrokerFs().fs;
  const write = disk.writeFileSync;
  disk.writeFileSync = (f, ...rest) => { write(f, ...rest); disk.utimesSync(f, stampMs / 1000, stampMs / 1000); };
  setBrokerOs({ fs: disk });
  const restoreMounts = setAssetMountsOs({ fs: disk, git: () => { throw new Error('fatal: not a git repository'); } });
  t.after(() => { restoreMounts(); setBrokerOs(); });
  return disk;
}

module.exports = { installFakeDisk };
