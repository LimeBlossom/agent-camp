/** Subject of the commit the harness makes when it parks leftover files on a card branch (cardClone parkLeftovers). */
export const PARK_COMMIT_SUBJECT = 'Park leftover work from card ';

/** True when a commit subject is one the harness parked, so the card's merge never carries it into the target. */
export function isParkCommitSubject(subject: string): boolean {
  return subject.startsWith(PARK_COMMIT_SUBJECT);
}
