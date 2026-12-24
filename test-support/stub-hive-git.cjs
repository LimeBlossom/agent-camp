'use strict';
// For tests that assert the registry and log.jsonl, never the hive's git history. Real hive git starts a process per
// commit step, which under gate load pushed a file with ~145 hives past --test-timeout (card deflake-archive-cause-5570).
const ok = () => ({ ok: true, out: '', err: '', timedOut: false });

module.exports = function stubHiveGit(hive) {
  hive.git = ok;
  hive.gitAsync = async () => ok();
  return hive;
};
