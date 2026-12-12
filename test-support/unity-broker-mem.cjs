'use strict';
// Fixed host-memory readings for tests that build a UnityBroker, so the start gate never reads this host's
// /proc/meminfo or /proc/pressure/memory. A caller's own readMeminfo or readMemoryPressure wins.
const FIXED_MEM_AVAILABLE_KB = 64 * 1024 * 1024;

function withFixedMemory(deps) {
  return {
    readMeminfo: () => `MemAvailable: ${FIXED_MEM_AVAILABLE_KB} kB\n`,
    readMemoryPressure: () => 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
    ...deps,
  };
}

module.exports = { withFixedMemory };
