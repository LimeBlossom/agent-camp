'use strict';
// The one way a test makes a scratch folder: a fresh dir under os.tmpdir() that is removed when the test ends.
//   const dir = makeTempDir(t, 'md-thing-');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rmTree = require('./rm-tree.cjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTree(dir));
  return dir;
}

module.exports = { makeTempDir };
