'use strict';

// Card task-20261214160318-858: a snip of a claude.ai artifact tab records the
// artifact link in context.json and the card body, and the card is routed to the
// project that owns the artifact when one is known, else Studio. Only the tab
// under the snip is read, and never for a window naming a private path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const ctxMod = loadTs('src/main/snipContext.ts');
const { artifactLinkOf } = ctxMod;
const { guessSnipProject, fileSnipCard, SNIP_ATTACH_DIR } = loadTs('src/main/snipCard.ts');
const { VALID_PROJECTS } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const ID = '3f2a9c1e-7b4d-4e8a-9d10-5a6b7c8d9e0f';
const LINK = `https://claude.ai/artifact/${ID}`;

test('artifactLinkOf keeps a claude.ai artifact link and nothing else', () => {
  assert.equal(artifactLinkOf(LINK), LINK);
  assert.equal(artifactLinkOf(`${LINK}?tab=code#x`), LINK, 'query and fragment are dropped');
  assert.equal(artifactLinkOf(`see ${LINK} please`), LINK);
  assert.equal(artifactLinkOf('https://claude.ai/chat/abc'), null);
  assert.equal(artifactLinkOf(`https://claude.ai.evil.example/artifact/${ID}`), null);
  assert.equal(artifactLinkOf(`https://evil.example/?u=https://claude.ai/artifact/${ID}`), null, 'a link inside another URL is not the tab');
  assert.equal(artifactLinkOf(''), null);
  assert.equal(artifactLinkOf(undefined), null);
});

test('an artifact mapped to a project routes there, else Studio', () => {
  const ctx = { window: {}, kind: 'other', artifactUrl: LINK, logs: [], errors: [] };
  assert.equal(guessSnipProject(ctx, VALID_PROJECTS), 'Studio');
  assert.equal(guessSnipProject(ctx, VALID_PROJECTS, { [ID]: 'WWR' }), 'WWR');
  assert.equal(guessSnipProject(ctx, VALID_PROJECTS, { [ID]: 'NoSuchProject' }), 'Studio');
  assert.equal(guessSnipProject({ ...ctx, artifactUrl: undefined }, VALID_PROJECTS, { [ID]: 'WWR' }), 'Studio');
});

test('the card body and context.json carry the artifact link', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-snip-art-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const context = { window: { title: 'Dash - Claude', wmClass: ['google-chrome', 'Google-chrome'] }, kind: 'other', artifactUrl: LINK, logs: [], errors: [] };
  const out = fileSnipCard(hive, { note: 'Chart is cut off', png: Buffer.from('P'), context, now: new Date('2026-12-14T20:00:00Z') }, { validProjects: VALID_PROJECTS });
  assert.equal(out.ok, true, out.error);
  const card = hive.tasks().tasks.find((c) => c.id === out.cardId);
  assert.match(card.description, new RegExp(`Artifact link: ${LINK}`));
  const saved = JSON.parse(fs.readFileSync(path.join(hive.root(), SNIP_ATTACH_DIR, out.cardId, 'context.json'), 'utf8'));
  assert.equal(saved.artifactUrl, LINK);
  assert.equal(card.project, 'Studio');
});

test('fileSnipCard files a mapped artifact snip to its project', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-snip-art-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const context = { window: { title: 'Dash - Claude', wmClass: ['google-chrome'] }, kind: 'other', artifactUrl: LINK, logs: [], errors: [] };
  const out = fileSnipCard(hive, { note: 'Fix chart', png: Buffer.from('P'), context, now: new Date('2026-12-14T20:00:00Z') }, { validProjects: VALID_PROJECTS, artifactProjects: { [ID]: 'WWR' } });
  assert.equal(out.ok, true, out.error);
  assert.equal(hive.tasks().tasks.find((c) => c.id === out.cardId).project, 'WWR');
});
