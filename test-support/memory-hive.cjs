'use strict';

// A HiveManager on a memory HiveStore under a fake home, so a handler test touches no disk (card task-20261214124335-871).
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { memoryHiveStore, fakeGitRunner } = loadTs('src/main/hiveSeams.ts');

const HOME = '/nonexistent-fake-home-871';
const ROOT = HOME + '/hive';

/** Options: git (a fakeGitRunner), ffMerge (extra HarnessFfMergeDeps fields), keepAgents. */
function memoryHive(opts = {}) {
  const store = memoryHiveStore();
  const hive = new HiveManager(() => HOME);
  hive.setStore(store);
  hive.setFfMergeDeps({ repos: {}, git: opts.git ?? fakeGitRunner(), ...(opts.ffMerge ?? {}) });
  hive.ensureHive();
  const agentDir = (id) => ROOT + '/agents/' + id;
  /** Makes an agent's outbox/inbox dirs, the way ensureAgent would. */
  const agent = (id) => {
    for (const d of ['outbox/.sent', 'inbox/.done']) store.mkdirp(agentDir(id) + '/' + d);
  };
  return {
    hive, store, home: HOME, root: ROOT, agentDir, agent,
    write: (p, v) => store.writeText(p, typeof v === 'string' ? v : JSON.stringify(v)),
    read: (p) => store.readText(p),
    readJson: (p) => JSON.parse(store.readText(p)),
    exists: (p) => store.exists(p),
    list: (p) => store.readdir(p),
    send: (id, name, msg) => { agent(id); store.writeText(agentDir(id) + '/outbox/' + name, JSON.stringify(msg)); },
  };
}

module.exports = { memoryHive, HOME, ROOT };
