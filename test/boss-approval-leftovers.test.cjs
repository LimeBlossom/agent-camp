'use strict';
// Leftovers of sending approval holds through the Boss: a document hold with no file, the verdict a re-asked hold
// reports, and what counts as a document's open question or notes file.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { approvalHoldMail, approvalDocument } = loadTs('src/main/bossHoldRouting.ts');

const card = { id: 'c1', title: 'design', brief: 'Design is in the chat.' };

test('a document hold with no named file says so in the mail', () => {
  const { body } = approvalHoldMail(card, { reason: 'needs a look', document: { paths: [], questions: [] } });
  assert.match(body, /no file was named/i);
});

const doc = (text, files = {}) => approvalDocument({ brief: text }, '/hive', undefined, (p) => p in files, (p) => files[p]);

test('open questions are read under a numbered heading and past its subheadings', () => {
  const md = '# Design\n\n## 4. Open questions\nWhich tray wins\n\n### Sound\nWho owns the bell\n\n## Next\nShip it\n';
  const { questions } = doc('See /w/design.md', { '/w/design.md': md });
  assert.deepEqual(questions, ['Which tray wins', 'Who owns the bell']);
});

test('absolute memory.md and board.md paths are not documents', () => {
  const files = { '/h/agents/a/memory.md': 'x', '/h/board.md': 'y', '/h/research/plan.md': 'z' };
  assert.deepEqual(doc(Object.keys(files).join(' and '), files).paths, [path.normalize('/h/research/plan.md')]);
});
