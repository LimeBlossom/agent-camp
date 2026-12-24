'use strict';

// Loaded with --require into a parked fixture and every node process it starts: appends the delay of each timer they
// arm to CAMP_PARKED_TIMERS, so the orphan probe can require that none of them would ever fire.
const fs = require('node:fs');

const log = process.env.CAMP_PARKED_TIMERS;
if (log) {
  const real = global.setTimeout;
  global.setTimeout = function (fn, ms, ...args) {
    fs.appendFileSync(log, `${ms}\n`);
    return real.call(this, fn, ms, ...args);
  };
}
