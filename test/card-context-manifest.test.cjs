'use strict';

/**
 * camp-card-keyed-context step 5: one harness-owned manifest maps each work kind to memory
 * lines and skill names (spec: vault Software Design/Card-Keyed Starting Context.md, Design 3;
 * Lime ruling 4: tags live in one manifest, not per-file frontmatter).
 *
 * The manifest is <hive>/context-manifest.json:
 *   { "kinds": { "<work kind>": { "memory": ["file.md", ...], "skills": ["name", ...] } },
 *     "omit":  { "memory": [...], "skills": [...] } }
 * "omit" is how a skill or memory file is deliberately kept out of every pack; anything in
 * neither place is a lint failure, so a new skill or memory file cannot slip in or out unseen.
 *
 * Unit API (src/main/contextPack.ts):
 *   readContextManifest(hiveRoot) -> manifest (throws, naming the file, when missing or malformed)
 *   kindLayer(manifest, kind) -> { memory: string[], skills: string[] }; a missing or unknown
 *     kind gets the code layer, never an empty one
 *   manifestLint(manifest, { skills: string[], memory: string[] }) -> string[] problems
 *   memoryLines(indexText, files) -> the MEMORY.md index lines that link to those files
 *   buildPack({ core, layer, memoryIndex }) -> string: core, then the layer's memory lines;
 *     skills are filtered in the native catalog, never injected
 *   claudeSkillOverrides(layer, allSkills) -> { [skill]: "off" } for every skill not in the layer
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const {
  readContextManifest, kindLayer, manifestLint, manifestLintToMail, memoryLines, buildPack, claudeSkillOverrides
} = loadTs('src/main/contextPack.ts');
const { WORK_KINDS } = loadTs('src/shared/workKind.ts');

const MANIFEST = {
  kinds: {
    code: { memory: ['feedback_no_magic_numbers.md'], skills: ['test-scope'] },
    'image-making': { memory: ['feedback_engine_capture_is_the_last_step.md'], skills: ['screenshot-review'] }
  },
  omit: { memory: ['user_hotkey_ergonomics.md'], skills: ['steam-upload'] }
};

const INDEX = [
  '# Memory Index (Global)',
  '- [feedback_no_magic_numbers.md](feedback_no_magic_numbers.md) - Named constants, not magic numbers',
  '- [feedback_engine_capture_is_the_last_step.md](feedback_engine_capture_is_the_last_step.md) - When iterating on an art look',
  '- [user_hotkey_ergonomics.md](user_hotkey_ergonomics.md) - Before proposing a keyboard shortcut'
].join('\n');

test('readContextManifest reads <hive>/context-manifest.json and fails loudly when it is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-cardctx-manifest-'));
  try {
    assert.throws(() => readContextManifest(dir), /context-manifest\.json/);
    fs.writeFileSync(path.join(dir, 'context-manifest.json'), '{ nope', 'utf8');
    assert.throws(() => readContextManifest(dir), /context-manifest\.json/);
    fs.writeFileSync(path.join(dir, 'context-manifest.json'), JSON.stringify(MANIFEST), 'utf8');
    assert.deepEqual(readContextManifest(dir).kinds.code.skills, ['test-scope']);
  } finally { rmTree(dir); }
});

test('kindLayer returns the layer for a kind the manifest tags', () => {
  assert.deepEqual(kindLayer(MANIFEST, 'image-making'), MANIFEST.kinds['image-making']);
});

test('a missing, unknown or untagged kind loads the code layer, never an empty one', () => {
  for (const kind of [undefined, null, 'no-such-kind', 'video']) {
    assert.deepEqual(kindLayer(MANIFEST, kind), MANIFEST.kinds.code, `kind ${String(kind)}`);
  }
});

test('manifestLint passes when every skill and memory file is tagged or omitted', () => {
  const problems = manifestLint(MANIFEST, {
    skills: ['test-scope', 'screenshot-review', 'steam-upload'],
    memory: ['feedback_no_magic_numbers.md', 'feedback_engine_capture_is_the_last_step.md', 'user_hotkey_ergonomics.md']
  });
  assert.deepEqual(problems, []);
});

test('manifestLint fails on a skill or memory file the manifest does not mention', () => {
  const problems = manifestLint(MANIFEST, {
    skills: ['test-scope', 'screenshot-review', 'steam-upload', 'brand-new-skill'],
    memory: ['feedback_no_magic_numbers.md', 'feedback_engine_capture_is_the_last_step.md', 'user_hotkey_ergonomics.md', 'feedback_new_rule.md']
  });
  assert.equal(problems.length, 2, problems.join('\n'));
  assert.ok(problems.some((p) => p.includes('brand-new-skill')), 'names the untagged skill');
  assert.ok(problems.some((p) => p.includes('feedback_new_rule.md')), 'names the untagged memory file');
});

test('manifestLint refuses a manifest without a code layer, since code is every kind\'s fallback', () => {
  const problems = manifestLint({ kinds: { video: { memory: [], skills: [] } }, omit: { memory: [], skills: [] } }, { skills: [], memory: [] });
  assert.ok(problems.some((p) => /code/.test(p)), problems.join('\n'));
});

test('manifestLint refuses a kind that is not a WORK_KIND', () => {
  const m = { kinds: { ...MANIFEST.kinds, visual: { memory: [], skills: [] } }, omit: MANIFEST.omit };
  const problems = manifestLint(m, { skills: ['test-scope', 'screenshot-review', 'steam-upload'], memory: [] });
  assert.ok(problems.some((p) => p.includes('visual')), `kinds are ${WORK_KINDS.join(', ')}: ${problems.join('\n')}`);
});

test('manifestLintToMail mails a problem once, and again only after it was fixed and came back', () => {
  const first = manifestLintToMail(['a', 'b'], []);
  assert.deepEqual(first.fresh, ['a', 'b']);
  const again = manifestLintToMail(['a', 'b', 'c'], first.mailed);
  assert.deepEqual(again.fresh, ['c'], 'a launch mails only the new problem');
  const fixed = manifestLintToMail(['c'], again.mailed);
  assert.deepEqual(fixed.fresh, []);
  assert.deepEqual(manifestLintToMail(['a', 'c'], fixed.mailed).fresh, ['a'], 'a fixed problem that returns is mailed again');
});

test('memoryLines returns the index lines for the layer\'s files, not the files\' bodies', () => {
  const lines = memoryLines(INDEX, ['feedback_no_magic_numbers.md']);
  assert.deepEqual(lines, ['- [feedback_no_magic_numbers.md](feedback_no_magic_numbers.md) - Named constants, not magic numbers']);
});

test('buildPack puts the core first, then the kind\'s memory lines, and nothing untagged', () => {
  const pack = buildPack({ core: 'CORE-SENTINEL', layer: kindLayer(MANIFEST, 'code'), memoryIndex: INDEX });
  assert.ok(pack.startsWith('CORE-SENTINEL'), 'core leads the pack so the cached prefix holds');
  assert.ok(pack.includes('Named constants, not magic numbers'), 'the code layer\'s memory line is in');
  assert.ok(!pack.includes('When iterating on an art look'), 'an image-making line stays out of a code pack');
  assert.ok(!pack.includes('keyboard shortcut'), 'an omitted file stays out of every pack');
  assert.ok(!pack.includes('Memory Index (Global)'), 'the whole index is never pasted');
});

test('buildPack never injects a skill body', () => {
  const pack = buildPack({ core: 'CORE', layer: { memory: [], skills: ['test-scope'] }, memoryIndex: INDEX });
  assert.ok(!/SKILL\.md|^---\nname:/m.test(pack), 'skills reach the worker through the native catalog only');
});

test('claudeSkillOverrides turns off every skill the kind layer does not tag', () => {
  const overrides = claudeSkillOverrides(kindLayer(MANIFEST, 'code'), ['test-scope', 'screenshot-review', 'steam-upload']);
  assert.deepEqual(overrides, { 'screenshot-review': 'off', 'steam-upload': 'off' });
});
