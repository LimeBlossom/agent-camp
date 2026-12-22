'use strict';
// Card 795: doneMail lists the mail that reached the Boss inbox, nothing else. A done the harness took over
// reaches no inbox; assert it with handledDones, which reads the done-handled-by-harness log rows
// (shaped like inbox mail: from, act, cardId, id, subject, body) so a test names which of the two paths ran.
function doneMail(hive, god) {
  return hive.inbox(god);
}
function handledDones(hive) {
  const rows = hive.logTail(2000);
  return rows.filter((e) => e.kind === 'done-handled-by-harness').map((e) => {
    const sent = rows.find((r) => r.kind === 'message' && r.id === e.id);
    return { from: e.from, act: 'done', cardId: e.cardId, id: e.id, subject: sent?.subject, body: e.summary };
  });
}
module.exports = { doneMail, handledDones };
