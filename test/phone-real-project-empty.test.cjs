'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { phoneSnapshot } = loadTs('src/main/phone.ts');

const snapshotProject = (projects) => {
  const deps = {
    state: () => ({ agents: [] }),
    tasks: () => ({ tasks: [{ id: 'c1', title: 'WWR: thing', project: 'WWR', status: 'todo', assignee: 'a' }] }),
    projects,
  };
  const snap = phoneSnapshot(deps, 'test');
  return JSON.stringify(snap).includes('"project":"WWR"');
};

test('an empty projects() list is treated as not loaded: the card keeps its project', () => {
  assert.equal(snapshotProject(() => []), true);
});

test('a loaded list that lacks the project blanks it', () => {
  assert.equal(snapshotProject(() => ['PokeCamp']), false);
});

test('a loaded list that has the project keeps it', () => {
  assert.equal(snapshotProject(() => ['WWR']), true);
});
