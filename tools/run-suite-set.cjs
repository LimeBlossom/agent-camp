'use strict';
// npm run test:unit | test:integration | test:sets: run one set (or both, unit first) through run-suite and print each set's wall time.
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sets } = require('./suite-sets.cjs');

const want = process.argv[2] === 'both' ? ['unit', 'integration'] : [process.argv[2]];
const all = sets();
let status = 0;
for (const name of want) {
  if (!all[name]) { console.error('usage: run-suite-set.cjs unit|integration|both'); process.exit(2); }
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(__dirname, 'run-suite.cjs'), ...all[name]], { stdio: 'inherit' });
  console.log(`suite set ${name}: ${all[name].length} files, ${((Date.now() - started) / 1000).toFixed(1)}s wall, exit ${r.status}`);
  if (r.status) status = r.status;
}
process.exit(status);
