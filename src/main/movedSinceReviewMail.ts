/** The mail for a replayed done refused because its branch moved after review: it goes to the card's worker. */
export interface MovedSinceReviewResult {
  branch: string;
  target: string;
  cardId?: string;
  reason: string;
  movedSinceReview: { reviewed: string; head: string; added: readonly string[] };
}

export function buildMovedSinceReviewMail(opts: {
  result: MovedSinceReviewResult;
  assignee: string | undefined;
  godId: string;
  workerAvailable: boolean;
}): { to: string; subject: string; body: string } {
  const { result, assignee, godId, workerAvailable } = opts;
  const m = result.movedSinceReview;
  const head = m.head.slice(0, 8);
  const toWorker = !!assignee && workerAvailable;
  const added = m.added.length ? m.added.map((s) => '- ' + s).join('\n') : '- (no commit subjects found)';
  const subject = 'AUTO-MERGE REFUSED ' + result.branch + (result.cardId ? ' for ' + result.cardId : '') + ': moved since review, send a fresh done at ' + head;
  const body = toWorker
    ? result.branch + ' moved since review (' + m.reviewed.slice(0, 8) + ' -> ' + head + '), so ' + result.target + ' was not advanced. Commits added since review:\n' + added + '\nSend a fresh done at ' + head + ' so the reviewer sees what merges.'
    : (assignee ?? 'The card') + "'s done picked " + result.branch + ', but ' + result.reason + ' (the worker is off or archived, so this mail comes to you). Commits added since review:\n' + added + '\nMerge the branch by hand, or reassign the card and ask for a fresh done at ' + head + '.';
  return { to: toWorker ? (assignee as string) : godId, subject, body };
}
