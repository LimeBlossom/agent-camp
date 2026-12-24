'use strict';

/** Preload that cancels the test named ABORT_TEST as its runner would, but only once FAKE_BROWSER_PID exists:
 *  a --test-timeout can expire on a loaded host before the browser has even started. */
const fs = require('node:fs');
const Module = require('node:module');
const { until } = require('./wait.cjs');

const { ABORT_TEST, FAKE_BROWSER_PID } = process.env;

function abortOnceUp(fn) {
  return async (t) => {
    const cancel = new AbortController();
    Object.defineProperty(t, 'signal', { value: AbortSignal.any([t.signal, cancel.signal]) });
    let done = false;
    until(() => done || fs.existsSync(FAKE_BROWSER_PID)).then(() => {
      if (done) return;
      cancel.abort();
      // A launch that took the signal has already sent SIGKILL, which wins. One that did not would wait
      // on this browser for ever, so end it here and let the run fail on how it died.
      process.kill(Number(fs.readFileSync(FAKE_BROWSER_PID, 'utf8')), 'SIGTERM');
    });
    try { await fn(t); } finally { done = true; }
  };
}

const load = Module._load;
Module._load = function (request, ...rest) {
  const test = load.call(this, request, ...rest);
  if (request !== 'node:test') return test;
  return Object.assign((name, options, fn) => test(name, options, name === ABORT_TEST ? abortOnceUp(fn) : fn), test);
};
