#!/usr/bin/env node
'use strict';
// Relinks submodules in every worktree of each repo given: a submodule whose .git file names a
// pruned worktree's gitdir gets its own module gitdir (files kept), an empty one is initialised.
//   node tools/worktree-submodule-doctor.cjs [--under <dir>] <repo> [<repo>...]
// --under limits it to worktrees inside <dir> (one agent's scratch folder).
// Prints each worktree it repaired or could not repair; exits 1 when any could not be repaired.
const { repairRepoSubmodules } = require('../test-support/load-ts.cjs')('src/main/worktreeSubmodules.ts');

async function main(argv) {
  const at = argv.indexOf('--under');
  const under = at >= 0 ? argv[at + 1] : undefined;
  const repos = at >= 0 ? argv.filter((_, i) => i !== at && i !== at + 1) : argv;
  if (!repos.length || (at >= 0 && !under)) { console.error('usage: worktree-submodule-doctor.cjs [--under <dir>] <repo> [<repo>...]'); return 2; }
  let failed = false;
  for (const repo of repos) {
    const reports = await repairRepoSubmodules(repo, under);
    if (!reports.length) console.log(`${repo}: every worktree's submodules are sound`);
    for (const r of reports) {
      for (const f of r.fixed) console.log(`${r.worktree}: ${f.action} ${f.path} (from ${f.from})`);
      for (const e of r.errors) { failed = true; console.log(`${r.worktree}: NOT repaired: ${e}`); }
    }
  }
  return failed ? 1 : 0;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
