'use strict';

/**
 * camp-card-keyed-context step 2: projects.json entries are {name, repo, ...} objects, and a
 * card whose project has no entry fails dispatch loudly instead of falling back to the
 * worker's home folder (spec: vault Software Design/Card-Keyed Starting Context.md, Design 1).
 *
 * Unit API (src/main/projects.ts):
 *   projectEntry(hiveRoot, name) -> { ok: true, entry: { name, repo, base? } } | { ok: false, error }
 *     repo is an absolute repo path, or null for a project with no repo (the worker gets a
 *     plain scratch folder). The repo key must be present: a missing key is an error, so
 *     "no repo" is always a written choice.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { projectEntry } = loadTs('src/main/projects.ts');
const { getValidProjects, dispatchTask } = loadTs('src/main/campTools.ts');

const CONTRACT = '## Contract\n- OBJECTIVE: x\n- OUTPUT: y\n- TOOLS: z\n- BOUNDARIES: w';

function tmpHive(projects) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-cardctx-projects-'));
  const hiveRoot = path.join(dir, 'hive');
  const outboxDir = path.join(dir, 'outbox');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.mkdirSync(outboxDir, { recursive: true });
  if (projects !== undefined) {
    fs.writeFileSync(path.join(hiveRoot, 'projects.json'), typeof projects === 'string' ? projects : JSON.stringify(projects), 'utf8');
  }
  return { dir, hiveRoot, outboxDir };
}

function withCard(hiveRoot, card) {
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [card] }), 'utf8');
}

const ENTRIES = [
  { name: 'WWR', repo: '/repos/GravityTactics', base: 'master' },
  { name: 'PokeCamp', repo: '/repos/munder-difflin', base: 'lime/local' },
  { name: 'Rulings', repo: null }
];

test('projectEntry returns the {name, repo, base} entry for a listed project', () => {
  const { dir, hiveRoot } = tmpHive(ENTRIES);
  try {
    const r = projectEntry(hiveRoot, 'WWR');
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.entry, { name: 'WWR', repo: '/repos/GravityTactics', base: 'master' });
  } finally { rmTree(dir); }
});

test('projectEntry accepts repo: null as a written "no repo" choice', () => {
  const { dir, hiveRoot } = tmpHive(ENTRIES);
  try {
    const r = projectEntry(hiveRoot, 'Rulings');
    assert.equal(r.ok, true, r.error);
    assert.equal(r.entry.repo, null);
  } finally { rmTree(dir); }
});

test('projectEntry fails loudly for a project with no entry, naming the project and projects.json', () => {
  const { dir, hiveRoot } = tmpHive(ENTRIES);
  try {
    const r = projectEntry(hiveRoot, 'ChillSeekers');
    assert.equal(r.ok, false);
    assert.match(r.error, /ChillSeekers/);
    assert.match(r.error, /projects\.json/);
  } finally { rmTree(dir); }
});

test('projectEntry refuses a bare-string entry and an object without a repo key', () => {
  const { dir, hiveRoot } = tmpHive(['ChillSeekers', { name: 'Studio' }]);
  try {
    const bare = projectEntry(hiveRoot, 'ChillSeekers');
    assert.equal(bare.ok, false, 'a bare name has no repo, so it is not an entry');
    assert.match(bare.error, /repo/);
    const noKey = projectEntry(hiveRoot, 'Studio');
    assert.equal(noKey.ok, false, 'an entry must say repo, even when it is null');
    assert.match(noKey.error, /repo/);
  } finally { rmTree(dir); }
});

test('projectEntry fails loudly when projects.json is missing or malformed (no bundled fallback)', () => {
  const missing = tmpHive();
  const bad = tmpHive('[ invalid');
  try {
    for (const { hiveRoot } of [missing, bad]) {
      const r = projectEntry(hiveRoot, 'WWR');
      assert.equal(r.ok, false, 'the bundled name list has no repos, so it cannot stand in for entries');
      assert.match(r.error, /projects\.json/);
    }
  } finally { rmTree(missing.dir); rmTree(bad.dir); }
});

test('getValidProjects reads names from {name, repo} entries', () => {
  const { dir, hiveRoot } = tmpHive(ENTRIES);
  try {
    assert.deepEqual([...getValidProjects(hiveRoot)], ['WWR', 'PokeCamp', 'Rulings']);
  } finally { rmTree(dir); }
});

test('dispatchTask refuses an existing card whose project has no projects.json entry', () => {
  const { dir, hiveRoot, outboxDir } = tmpHive(ENTRIES);
  try {
    withCard(hiveRoot, { id: 'card-cs', title: 'x', project: 'ChillSeekers', status: 'todo' });
    const r = dispatchTask({ card: 'card-cs', assignee: 'quaxly-mvnvoaig', contract: CONTRACT, hiveRoot, outboxDir });
    assert.equal(r.ok, false, 'dispatch must not fall back to the home folder');
    assert.match(r.error, /ChillSeekers/);
    assert.match(r.error, /projects\.json/);
    assert.deepEqual(fs.readdirSync(outboxDir), [], 'a refused dispatch writes nothing');
  } finally { rmTree(dir); }
});

test('dispatchTask refuses an existing card with no project on file and none given (fix list 5)', () => {
  const { dir, hiveRoot, outboxDir } = tmpHive(ENTRIES);
  try {
    withCard(hiveRoot, { id: 'card-none', title: 'x', status: 'todo' });
    const r = dispatchTask({ card: 'card-none', assignee: 'quaxly-mvnvoaig', contract: CONTRACT, hiveRoot, outboxDir });
    assert.equal(r.ok, false, 'the spawn would refuse it, so the dispatch does');
    assert.match(r.error, /no project/);
    assert.deepEqual(fs.readdirSync(outboxDir), []);
    const given = dispatchTask({ card: 'card-none', project: 'WWR', assignee: 'quaxly-mvnvoaig', contract: CONTRACT, hiveRoot, outboxDir });
    assert.equal(given.ok, true, given.error);
  } finally { rmTree(dir); }
});

test('dispatchTask refuses a new card whose project is a bare name with no repo entry', () => {
  const { dir, hiveRoot, outboxDir } = tmpHive([...ENTRIES, 'ChillSeekers']);
  try {
    const r = dispatchTask({
      card: { id: 'card-new', title: 'New card', project: 'ChillSeekers' },
      assignee: 'quaxly-mvnvoaig', contract: CONTRACT, hiveRoot, outboxDir
    });
    assert.equal(r.ok, false);
    assert.match(r.error, /ChillSeekers/);
    assert.match(r.error, /repo/);
  } finally { rmTree(dir); }
});

test('dispatchTask accepts cards whose project has an entry, repo or null', () => {
  const { dir, hiveRoot, outboxDir } = tmpHive(ENTRIES);
  try {
    withCard(hiveRoot, { id: 'card-wwr', title: 'x', project: 'WWR', status: 'todo' });
    const a = dispatchTask({ card: 'card-wwr', assignee: 'quaxly-mvnvoaig', contract: CONTRACT, hiveRoot, outboxDir });
    assert.equal(a.ok, true, a.error);
    const b = dispatchTask({
      card: { id: 'card-rule', title: 'A ruling', project: 'Rulings' },
      assignee: 'quaxly-mvnvoaig', contract: CONTRACT, hiveRoot, outboxDir
    });
    assert.equal(b.ok, true, b.error);
  } finally { rmTree(dir); }
});
