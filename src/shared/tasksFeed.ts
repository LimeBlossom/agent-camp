/** Version-gated task ledger reads: a poll that already holds the current version gets a short reply instead of the whole ledger. */

export type TasksReply =
  | { version: string; unchanged: true }
  | { version: string; unchanged?: false; ledger: unknown; /** Card 5368: archived ids that are not live, for the kanban's count line. */ olderInArchive?: number };

/** The ledger fetcher for one reader: remembers the last version and ledger, and sends the version with each poll. */
export function createTasksFeed(since: (knownVersion: string | null) => Promise<TasksReply>): () => Promise<unknown> {
  let version: string | null = null;
  let ledger: unknown = null;
  return async () => {
    const reply = await since(version);
    if (reply.unchanged === true) return ledger;
    version = reply.version;
    ledger = reply.ledger;
    return ledger;
  };
}
