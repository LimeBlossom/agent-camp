'use strict';

// Card task-20261209001029-2500: the Camp build queue and the model catalog take the Camp repo from
// <hive>/projects.json PokeCamp.repo, never from CAMP_REPO_PATH (the packaged app has no such variable).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

delete process.env.CAMP_REPO_PATH;
const { campRepo } = loadTs('src/main/workspacePaths.ts');

const hiveWith = (t, entries) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-repo-'));
  t.after(() => rmTree(dir));
  if (entries) fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify(entries));
  return dir;
};

test('campRepo reads PokeCamp.repo with CAMP_REPO_PATH unset', (t) => {
  const hive = hiveWith(t, [{ name: 'PokeCamp', repo: '/srv/camp' }]);
  assert.equal(campRepo(hive), '/srv/camp');
});

test('campRepo is empty with no hive, no file or no PokeCamp entry', (t) => {
  assert.equal(campRepo(null), '');
  assert.equal(campRepo(hiveWith(t, null)), '');
  assert.equal(campRepo(hiveWith(t, [{ name: 'Other', repo: '/x' }])), '');
});

test('campRepo ignores CAMP_REPO_PATH in the environment', (t) => {
  process.env.CAMP_REPO_PATH = '/from/env';
  t.after(() => { delete process.env.CAMP_REPO_PATH; });
  assert.equal(campRepo(hiveWith(t, null)), '');
});

test('index.ts no longer reads CAMP_REPO_PATH', () => {
  const src = indexSource();
  assert.equal(/process\.env\.CAMP_REPO_PATH/.test(src), false);
  assert.equal((src.match(/campRepo\(hive\.root\(\)\)/g) || []).length, 2);
});
