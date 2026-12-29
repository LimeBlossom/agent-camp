'use strict';

// The owed-question table (test-support/owed-question-table-fixture.cjs) with the ask already there when the close is
// tried, for every closer but the harness merge.
const { existingAskCases } = require('../test-support/owed-question-table-fixture.cjs');

existingAskCases((closer) => closer !== 'harness merge');
existingAskCases((closer) => closer !== 'harness merge');
