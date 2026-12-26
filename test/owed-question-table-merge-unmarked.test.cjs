'use strict';

// The owed-question table (test-support/owed-question-table-fixture.cjs) with the ask already there when the close is
// tried, for the harness merge, the slowest closer: the unmarked asks.
const { existingAskCases, GATE_ROWS } = require('../test-support/owed-question-table-fixture.cjs');

existingAskCases((closer) => closer === 'harness merge', (row) => GATE_ROWS.includes(row));
