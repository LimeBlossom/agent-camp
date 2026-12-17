'use strict';

// The server's part of the phone Tasks view (card 2048), for page tests: the /api/state reply for a poll
// carries the board the view filters to, plus the whole board's counts. The fake applies the same real
// functions the server does (phone.ts phoneTasksPanel / phoneTasksView), so a page test sees what a phone gets.
const loadTs = require('./load-ts.cjs');

const { phoneTasksPanel, phoneTasksView } = loadTs('src/main/phone.ts');

// A fixture that names a field as undefined still gets the default, as the server's entries do.
function definedOnly(t) { return Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined)); }

function serveState(state, url) {
  if (!state || !state.board) return state;
  const entries = state.board.map((t) => ({ createdAt: '', startedAt: '', doneAt: '', updatedAt: '', priority: '', assignee: '', project: 'Other', ...definedOnly(t) }));
  const panel = phoneTasksPanel(entries, phoneTasksView(new URL(url, 'http://localhost').searchParams.get('tv')));
  // The snapshot's awaiting-close count comes from the whole live board, not the view, so it rides through unchanged.
  const awaitingClose = state.taskOptions && state.taskOptions.awaitingClose;
  return { ...state, ...panel, ...(awaitingClose ? { taskOptions: { ...panel.taskOptions, awaitingClose } } : {}) };
}

module.exports = { serveState };
