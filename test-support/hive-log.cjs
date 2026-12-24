'use strict';

// Read a live hive's log through the hive, never from disk. The hive appends
// log.jsonl asynchronously and flushWritesSync skips the append already in
// flight, so a raw read can miss a row under load. logTail merges it in.
// Neither function takes a limit: both return the WHOLE log.

const logRows = (hive) => hive.logTail(Infinity);
/** The same rows as JSONL text, for callers that filter or parse lines. */
const logText = (hive) => logRows(hive).map((r) => JSON.stringify(r) + '\n').join('');

module.exports = { logRows, logText };
