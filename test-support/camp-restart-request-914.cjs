'use strict';

// Fixture for the restart request object (card 914): src/main/campRestartRequest.ts createCampRestarts, with every
// outside effect recorded. A test sets s.gate, s.settling or s.resumable and waits on the state it asserts.
const { after } = require('node:test');
const loadTs = require('./load-ts.cjs');

const soft = (file) => { try { return loadTs(file); } catch (error) { return { loadError: error }; } };
const requestModule = soft('src/main/campRestartRequest.ts');

const turn = () => new Promise((resolve) => setImmediate(resolve));
// Enough event loop turns for every waiter to poll again.
const turns = async () => { for (let i = 0; i < 30; i++) await turn(); };
// The poll of a waiter under test. Once the file's tests are over it never resolves, so a waiter a test left behind
// does not keep the process alive.
let over = false;
after(() => { over = true; });
const pollTurn = () => (over ? new Promise(() => {}) : turn());
const until = async (cond) => { while (!cond()) await turn(); };

const GATE = { since: 0, branch: 'w/a' };

function rig(deps = {}) {
  if (requestModule.loadError) throw requestModule.loadError;
  const s = {
    now: 0, gate: null, settling: [], resumable: new Set(['old']), shutdownPending: false, externalPending: false,
    holds: 0, markers: 0, turnsHeld: false, wraps: [], drains: [], fires: 0, logs: [], mails: [], published: [], order: []
  };
  const restarts = requestModule.createCampRestarts({
    precheck: () => ({ ok: true }),
    blockers: () => [],
    hold: () => { s.holds++; s.order.push('hold'); },
    release: () => { s.holds--; s.order.push('release'); },
    gate: () => s.gate,
    takeMarker: () => { s.markers++; s.order.push('marker'); return () => { s.markers--; }; },
    settling: () => s.settling,
    resumable: () => new Set(s.resumable),
    startWrapUp: (resumable) => { s.wraps.push([...resumable]); s.turnsHeld = true; s.order.push('wrap-up'); return { ok: true }; },
    // closingTime.cancel: a cancelled or failed restart gives the floor its turns back.
    endWrapUp: () => { s.turnsHeld = false; },
    drainTools: async (startedAtMs, _isCancelled, waited) => { s.drains.push({ startedAtMs, ...waited }); return { cancelled: false }; },
    fire: async () => { s.fires++; return { ok: true }; },
    shutdownPending: () => s.shutdownPending,
    externalPending: () => s.externalPending,
    publish: (state) => s.published.push(state && state.phase),
    log: (row) => s.logs.push(row),
    mailBoss: (subject, body) => s.mails.push(subject + ' ' + body),
    now: () => s.now,
    sleep: pollTurn,
    ...deps
  });
  return { s, restarts, rows: (kind) => s.logs.filter((row) => row.kind === kind) };
}

module.exports = { requestModule, rig, turn, pollTurn, turns, until, GATE };
