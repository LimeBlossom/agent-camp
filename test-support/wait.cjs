'use strict';

const POLL_MS = 20;

/** Resolves once cond() (sync or async) is truthy. No deadline: the test runner's per-test timeout is the only cap. */
async function until(cond) {
  while (!(await cond())) await new Promise((r) => setTimeout(r, POLL_MS));
}

module.exports = { until };
