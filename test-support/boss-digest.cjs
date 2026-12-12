'use strict';
// Card 2396: mail the harness files for the Boss as a digest line skips the inbox; the full message is kept in
// the Boss's inbox/.done marked digest. Tests that asserted on such a notice in the inbox read it from here.
const fs = require('node:fs');
const path = require('node:path');

/** The digest messages filed for `godId`, oldest first by file name. */
module.exports = function filedDigest(hive, godId) {
  const dir = path.join(hive.root(), 'agents', godId, 'inbox', '.done');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
    .filter((m) => m && m.digest === true);
};
