'use strict';
// Card 3986: a worker whose git write to a project's base is refused by the jail is told the merge tool is the route.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { baseRefNotice, refusedBases } = loadTs('src/main/baseRefNotice.ts');

const BASES = ['master', 'lime/local'];

test('a refused lock or rename on a base ref names the base and the merge tool', () => {
  const lock = "error: cannot lock ref 'refs/heads/master': Unable to create '/r/.git/refs/heads/master.lock': Read-only file system";
  assert.deepEqual(refusedBases(lock, BASES), ['master']);
  const busy = "fatal: update_ref failed for ref 'refs/heads/lime/local': cannot update ref 'refs/heads/lime/local': unable to append to '/r/.git/logs/refs/heads/lime/local': Device or resource busy";
  assert.deepEqual(refusedBases({ stdout: '', stderr: busy }, BASES), ['lime/local']);
  const push = ' ! [remote rejected] HEAD -> master (failed to update ref)';
  assert.deepEqual(refusedBases([null, push], BASES), []);
  const line = baseRefNotice(lock, BASES);
  assert.match(line, /`master` read-only/);
  assert.match(line, /merge tool/);
});

test('own-branch errors, successes and look-alike branch names get no notice', () => {
  assert.equal(baseRefNotice("error: cannot lock ref 'refs/heads/tepig/x': reference already exists", BASES), null);
  assert.equal(baseRefNotice("error: cannot lock ref 'refs/heads/master-old': Read-only file system", BASES), null);
  assert.equal(baseRefNotice('Updated refs/heads/master', BASES), null);
  assert.equal(baseRefNotice("error: cannot lock ref 'refs/heads/master': Read-only file system", []), null);
  assert.equal(baseRefNotice(undefined, BASES), null);
});
