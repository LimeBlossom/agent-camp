'use strict';

// Card camp-stale-wrapup-after-restart: the Boss's order "WRAP UP: park work, save memory, reply WRAP-UP-ACK" carries the
// ACK name in its subject, so isShutdownOrder took it for a report and the app-start sweep never filed it. A worker's
// WRAP-UP-ACK sent as a done must not enter the card-done path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { hiveSource } = require('../test-support/main-source.cjs');

const { isShutdownOrder, isWrapUpAck } = loadTs('src/main/closingTime.ts');

const msg = (subject, act = 'request', extra = {}) => ({ id: 'm', from: 'god', to: 'bulba', act, subject, ...extra });

test('the Boss order that names WRAP-UP-ACK in its subject is a shutdown order', () => {
  assert.equal(isShutdownOrder(msg('WRAP UP: park work, save memory, reply WRAP-UP-ACK')), true);
  assert.equal(isShutdownOrder(msg('WRAP UP: park work, update memory.md, reply WRAP-UP-ACK')), true);
  assert.equal(isShutdownOrder(msg('WRAP-UP')), true);
  assert.equal(isShutdownOrder(msg('WRAP UP')), true);
});

test('acks, completions and cancellations are not shutdown orders', () => {
  for (const s of ['WRAP-UP-ACK', 'Wrap up ack', 'WRAP-UP-COMPLETE', 'WRAP-UP CANCELLED', 'CLOSING-TIME-ACK']) {
    assert.equal(isShutdownOrder(msg(s)), false, s);
  }
  assert.equal(isShutdownOrder(msg('WRAP UP: park work', 'inform')), false, 'an inform is never an order');
});

test('a done whose subject is a WRAP-UP-ACK is recognised as an ack', () => {
  assert.equal(isWrapUpAck('WRAP-UP-ACK'), true);
  assert.equal(isWrapUpAck('  Wrap up ack: parked 1855'), true);
  assert.equal(isWrapUpAck('CLOSING-TIME-ACK'), true);
});

test('a done that names a card or reports work is not an ack', () => {
  assert.equal(isWrapUpAck('task-20261205070515-1855 done: tokens, tests'), false);
  assert.equal(isWrapUpAck('WRAP UP: park work, save memory, reply WRAP-UP-ACK'), false, 'the order is not an ack');
  assert.equal(isWrapUpAck(undefined), false);
});

test('hive.ts routes a done WRAP-UP-ACK as an inform, never into the done path', () => {
  const source = hiveSource();
  assert.match(source, /if \(msg\.act === 'done' && isWrapUpAck\(msg\.subject\)\) msg\.act = 'inform';\s*\n\s*if \(msg\.act === 'done'\) \{/);
});
