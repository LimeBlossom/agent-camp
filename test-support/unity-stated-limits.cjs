'use strict';
const assert = require('node:assert/strict');

/** The run cap and start spacing a rendered Unity prompt states, as numbers. */
function statedLimits(text) {
  const m = text.match(/Queue: 1 run\/project, (max (\d+) at once.*?)[.;]/);
  assert.ok(m, 'the prompt states the run limits');
  const every = m[1].match(/1\/agent\/(\d+) (min|s)\b/);
  return { text: m[1], cap: Number(m[2]), cooldownSec: every ? Number(every[1]) * (every[2] === 'min' ? 60 : 1) : 0 };
}

module.exports = { statedLimits };
