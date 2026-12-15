'use strict';
// In-memory ConfigFileStore for src/main/config.ts (setConfigFileStore): the config file lives in a Map, so a unit test never touches disk.
function memoryConfigStore() {
  const files = new Map();
  let clock = 0;
  const missing = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  return {
    files,
    stat(p) { const f = files.get(p); if (!f) throw missing(p); return { mtimeMs: f.mtimeMs, size: f.text.length, ino: 1 }; },
    exists: (p) => files.has(p),
    read(p) { const f = files.get(p); if (!f) throw missing(p); return f.text; },
    write(p, text) { files.set(p, { text, mtimeMs: ++clock }); },
    mkdirp() {}
  };
}
module.exports = { memoryConfigStore };
