'use strict';
// Fixed host-memory readings for tests that build a UnityBroker, so the start gate never reads this host's
// /proc/meminfo or cgroups. A caller's own readMeminfo or cgroupIo wins.
const FIXED_MEM_AVAILABLE_KB = 64 * 1024 * 1024;

const missing = () => { throw Object.assign(new Error('no cgroups in this test'), { code: 'ENOENT' }); };
const NO_CGROUPS = { read: missing, list: missing };

function withFixedMemory(deps) {
  return {
    readMeminfo: () => `MemAvailable: ${FIXED_MEM_AVAILABLE_KB} kB\n`,
    cgroupIo: NO_CGROUPS,
    earlyoomArgs: () => null,
    ...deps,
  };
}

module.exports = { withFixedMemory, NO_CGROUPS };
