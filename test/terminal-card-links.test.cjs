'use strict';

/**
 * Card ids in terminal output become links that open the card. The matcher only
 * underlines ids the ledger actually holds, so ordinary hyphenated words and
 * path segments never light up.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { cardIdLinksIn } = loadTs('src/shared/terminalCardIds.ts');

const KNOWN = new Set(['hive-card-staleness-sweep', 'cs-cursor-ce01a', 'snip-20261129-235159', 'catalog-go', 'wwr-junk-spider']);
const ids = (line) => cardIdLinksIn(line, KNOWN).map((l) => l.id);

test('ids from the snip are found, with their columns', () => {
  const line = '- Closing the 6 cards Opus flagged: `hive-card-staleness-sweep`';
  const links = cardIdLinksIn(line, KNOWN);
  assert.equal(links.length, 1);
  assert.equal(links[0].id, 'hive-card-staleness-sweep');
  assert.equal(line.slice(links[0].start, links[0].end), 'hive-card-staleness-sweep');
  assert.deepEqual(ids('- Signing off the cursor: cs-cursor-ce01a'), ['cs-cursor-ce01a']);
});

test('several ids on one line, with sentence punctuation around them', () => {
  assert.deepEqual(ids('(catalog-go), snip-20261129-235159. then "wwr-junk-spider";'),
    ['catalog-go', 'snip-20261129-235159', 'wwr-junk-spider']);
});

test('hyphenated words that are not cards stay plain', () => {
  assert.deepEqual(ids('a well-known follow-up on the long-running build'), []);
  assert.deepEqual(ids('hive-card-staleness-sweeps and xcs-cursor-ce01a and cs-cursor-ce01a2'), []);
});

test('an id inside a path, url or filename is not a card link', () => {
  assert.deepEqual(ids('see research/wwr-junk-spider/sheet.png'), []);
  assert.deepEqual(ids('/home/x/card-attachments/snip-20261129-235159/snip.png'), []);
  assert.deepEqual(ids('https://example.com/catalog-go'), []);
  assert.deepEqual(ids('open catalog-go.md now'), []);
  assert.deepEqual(ids('flag --catalog-go'), []);
});

test('no known ids, or an empty line, gives nothing', () => {
  assert.deepEqual(cardIdLinksIn('cs-cursor-ce01a', new Set()), []);
  assert.deepEqual(cardIdLinksIn('', KNOWN), []);
});

test('clicking a rendered card-id link opens that card, even with a plain click', () => {
  const { cardIdTerminalLinks } = loadTs('src/shared/terminalCardIds.ts');
  const opened = [];
  const links = cardIdTerminalLinks('- open `catalog-go` question', 4, KNOWN, (id) => opened.push(id));
  assert.equal(links.length, 1);
  assert.equal(links[0].range.start.y, 4);
  assert.equal(links[0].decorations.underline, true);
  links[0].activate({ metaKey: false, ctrlKey: false });
  assert.deepEqual(opened, ['catalog-go']);
});

test('an unknown id renders no link', () => {
  const { cardIdTerminalLinks } = loadTs('src/shared/terminalCardIds.ts');
  assert.deepEqual(cardIdTerminalLinks('see not-a-card-20261116 here', 1, KNOWN, () => {}), []);
});
