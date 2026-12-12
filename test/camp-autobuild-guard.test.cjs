'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Loads test/camp-autobuild.test.cjs with require('@electron/asar') forced to fail with the given error code,
// and reports the error the file's top-level guard throws.
function loadWithAsarError(code) {
  const target = path.resolve(__dirname, 'camp-autobuild.test.cjs');
  const script = `
    const Module = require('node:module');
    const orig = Module._load;
    Module._load = function (request, ...rest) {
      if (request === '@electron/asar') { const e = new Error('simulated ' + process.env.FAKE_CODE); e.code = process.env.FAKE_CODE; throw e; }
      return orig.call(this, request, ...rest);
    };
    try { require(process.env.TARGET); }
    catch (e) { console.log(JSON.stringify({ message: e.message, code: e.code, causeCode: e.cause && e.cause.code })); }
  `;
  const run = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: { ...process.env, TARGET: target, FAKE_CODE: code },
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split('\n').pop());
}

test('a missing node_modules still gets the clear message, with the original error as cause', () => {
  const err = loadWithAsarError('MODULE_NOT_FOUND');
  assert.match(err.message, /node_modules/);
  assert.equal(err.causeCode, 'MODULE_NOT_FOUND');
});

test('an unrelated require error is rethrown as itself, not labelled as missing node_modules', () => {
  const err = loadWithAsarError('EACCES');
  assert.equal(err.code, 'EACCES');
  assert.equal(err.message, 'simulated EACCES');
  assert.doesNotMatch(err.message, /node_modules/);
});
