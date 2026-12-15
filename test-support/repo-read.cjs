'use strict';
// Read-only view of the checked-out repo (source text, locale JSON) for tests that assert on shipped code.
// Writes nothing and touches no fixture, so a unit test may use it; temp dirs and mutation stay behind node:fs.
const fs = require('node:fs');

module.exports = {
  readFileSync: (p, enc) => fs.readFileSync(p, enc),
  existsSync: (p) => fs.existsSync(p),
  statSync: (p) => fs.statSync(p),
};
