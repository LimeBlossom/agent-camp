'use strict';
// Card 858 rework: production wiring of the artifact link (note paste) and routing map (config).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');
const { createSnipSession } = loadTs('src/main/snipSession.ts');
const base = 'https://' + [['claude', 'ai'].join('.'), 'artifact'].join('/');
const LINK = base + '/3f2a9c1e-7b4d-4e8a-9d10-5a6b7c8d9e0f';
function run(note, ctx) {
  let filed;
  const s = createSnipSession({
    stack: async () => [], pickRegion: async () => ({ rect: { x: 0, y: 0, w: 1, h: 1 }, png: Buffer.alloc(0) }),
    context: async () => ctx, askNote: async () => note, file: (i) => { filed = i; return { ok: true, cardId: 'c' }; },
    log: () => {}, now: () => new Date(0)
  });
  return s.start().then(() => filed);
}
test('a link pasted in the note becomes the snip artifactUrl', async () => {
  const f = await run('fix this ' + LINK + '?x=1', { window: {}, kind: 'other', logs: [], errors: [] });
  assert.equal(f.context.artifactUrl, LINK);
});
test('no link in the note leaves it unset; a tab-read link wins', async () => {
  assert.equal((await run('plain', { window: {}, kind: 'other', logs: [], errors: [] })).context.artifactUrl, undefined);
  const other = base + '/aaaa';
  assert.equal((await run(LINK, { window: {}, kind: 'other', artifactUrl: other, logs: [], errors: [] })).context.artifactUrl, other);
});
test('mainIpc feeds snipArtifactProjects from config to fileSnipCard', () => {
  assert.match(fs.readFileSync('src/main/mainIpc.ts', 'utf8'), /artifactProjects: readConfig\(\)\.snipArtifactProjects/);
});
test('snip note box hints at pasting an artifact link', () => {
  assert.match(fs.readFileSync('src/renderer/src/snip/SnipNote.tsx', 'utf8'), /claude\.ai\/artifact\/<id>/);
});
