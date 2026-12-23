'use strict';

const POLL_MS = 20;

/** Resolves once cond() (sync or async) is truthy. No deadline: the test runner's per-test timeout is the only cap. */
async function until(cond) {
  while (!(await cond())) await new Promise((r) => setTimeout(r, POLL_MS));
}

/** until() for code that cannot yield, such as a process 'exit' handler. */
function untilSync(cond) {
  const nap = new Int32Array(new SharedArrayBuffer(4));
  while (!cond()) Atomics.wait(nap, 0, 0, POLL_MS);
}

module.exports = { until, untilSync };
