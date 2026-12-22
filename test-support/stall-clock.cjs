'use strict';

/** Preload that plays a long stall under load: every STALL_EVERY reads of Date.now() add STALL_MS to the wall clock.
 *  A test that holds rows on the real clock sees them come due mid-test; one with its own clock does not.
 *  node --require ./test-support/stall-clock.cjs --test test/gate-hold-head-807.test.cjs */
const STALL_MS = 10 * 60_000;
const STALL_EVERY = 200;
const real = Date.now;
let reads = 0;
Date.now = () => { reads += 1; return real() + Math.floor(reads / STALL_EVERY) * STALL_MS; };
