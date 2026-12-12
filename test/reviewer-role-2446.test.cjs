'use strict';

// Card 2446: the outbox router sends the reviewer's mail only to the Boss and the harness. Its file writes are
// held by the read-only reviewer jail (card 2932, test/reviewer-jail-2932.test.cjs), not by a shell parser.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { reviewerMailError } = loadTs('src/main/reviewerMail.ts');

test('mail: the router refuses the reviewer\'s mail to anyone but god, boss and harness', () => {
  const isGod = (id) => id === 'god-1';
  for (const to of ['boss', 'god-1', 'harness']) assert.equal(reviewerMailError(to, isGod), null, to);
  for (const to of ['w1', 'broadcast', undefined]) assert.match(reviewerMailError(to, isGod) || '', /reviewer-mail-boss-only/, String(to));
});
