'use strict';
// Fake AssetMountsOs (src/main/unityAssetMounts.ts): the in-memory broker fs plus a scripted git.
// tracked: { projectDir: [relPath...] } (ls-files), ignored: { sourceDir: [relPrefix...] } (check-ignore), origins: { projectDir: url }.
const { fakeBrokerFs } = require('./fake-broker-fs.cjs');

function fakeAssetOs({ seed = {}, tracked = {}, ignored = {}, origins = {} } = {}) {
  const disk = fakeBrokerFs(seed);
  const calls = [];
  const fail = (m) => { const e = new Error(m); e.status = 128; return e; };
  const git = (args) => {
    calls.push(args);
    const dir = args[1]; const cmd = args[2];
    if (cmd === 'ls-files') {
      if (!tracked[dir]) throw fail('fatal: not a git repository');
      const sfx = args[args.length - 1].replace(/^\*/, '');
      const hit = tracked[dir].filter((p) => p.endsWith(sfx));
      return hit.length ? hit.join('\0') + '\0' : '';
    }
    if (cmd === 'check-ignore') {
      const asset = args[args.length - 1];
      if ((ignored[dir] || []).some((p) => asset === p || asset.startsWith(p + '/'))) return '';
      throw fail('not ignored');
    }
    if (cmd === 'config') {
      if (origins[dir] === undefined) throw fail('no origin');
      return origins[dir] + '\n';
    }
    throw new Error('unscripted git ' + args.join(' '));
  };
  return { os: { fs: disk.fs, git }, disk, calls };
}
module.exports = { fakeAssetOs };
