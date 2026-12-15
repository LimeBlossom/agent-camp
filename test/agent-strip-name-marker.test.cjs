'use strict';

// The still guard (scripts/agent-strip-still/run.cjs) measures [data-agent-name]. The marker must sit on the
// element that holds the name text (the one that ellipsises), so a collapsing name shows up as a narrow box,
// not a flex wrapper that stays wide. Source-level: the card's module graph imports CSS, which Node cannot load.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src', 'renderer', 'src', 'components');
const read = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');

// The opening tag that starts at the marker: up to its first '>' once arrow '=>' is removed.
function openingTagAt(src, marker) {
  const at = src.indexOf(marker);
  assert.ok(at >= 0, `marker ${marker} not found`);
  const rest = src.slice(at).replace(/=>/g, '');
  return rest.slice(0, rest.indexOf('>'));
}

test('AgentCard: the marker is on the name text element, not the flex wrapper', () => {
  const src = read('AgentCard.tsx');
  assert.equal((src.match(/data-agent-name=/g) || []).length, 1, 'one marker per card');
  const tag = openingTagAt(src, 'data-agent-name="1"');
  assert.match(tag, /textOverflow:\s*'ellipsis'/, `marker sits on the wrapper: ${tag}`);
});

test('AgentNameEditor: the name text span carries the marker when the card asks for it', () => {
  const src = read('AgentNameEditor.tsx');
  const tag = openingTagAt(src, 'data-agent-name=');
  assert.match(tag, /textOverflow:\s*'ellipsis'/, `marker not on the text span: ${tag}`);
  assert.match(src, /markName\?: boolean/);
});

test('AgentCard passes markName to the editor so the editor branch is measured too', () => {
  const src = read('AgentCard.tsx');
  assert.match(src, /<AgentNameEditor name=\{name\} onCommit=\{onRename\} uppercase markName/);
});
