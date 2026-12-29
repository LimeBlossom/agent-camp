/** A visual reviewer's send-back takes the open asks showing a passed image off ASK ME. */

import { hasOpenAsk } from '../shared/openAsk';
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';
import { askShowsJudgedImage, isVisualReviewerRole, type VisualVerdict } from './visualVerdict';
import { withdrawAsks } from './withdrawAsk';

/** Withdraws every open ask that embeds a picture whose newest verdict in `verdicts` is PASS, on any card, and mails
 *  the Boss once per card. Nothing when `from` is not a visual reviewer: no one else judged the art.
 *  Camp's player-text hold stays: only Lime ends it. */
export function withdrawSentBackImageAsks(this: HiveManager, reviewedId: string, verdicts: readonly VisualVerdict[], from: string): void {
  try {
    if (!isVisualReviewerRole(this.registry().agents[from]?.role)) return;
    // Oldest first, so the map keeps the newest verdict on each picture, whoever recorded it.
    const newest = new Map([...verdicts].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).map((v) => [v.imageSha256, v]));
    const passed = [...newest.values()].filter((v) => v.verdict === 'PASS');
    if (!passed.length) return;
    const root = this.root() ?? undefined;
    const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
    for (const card of ledger.filter((t) => !!t && !t.supersededBy && hasOpenAsk(t))) {
      const now = new Date().toISOString();
      const patch: Record<string, unknown> = {};
      const reason = `The visual PASS on ${reviewedId} behind this ask was sent back by ${from}.`;
      const closed = withdrawAsks(card as unknown as Record<string, unknown>, patch, now, `Withdrawn by Camp. ${reason}`,
        (e) => e.q !== card.playerTextHold?.q && passed.some((v) => askShowsJudgedImage(String(e.q), v, root)));
      if (!closed.length) continue;
      // The sent-back card goes on through its own rework; another card waits for the Boss, so its worker does not start without the answer.
      const waits = card.id !== reviewedId && (card.status === 'todo' || card.status === 'blocked');
      if (waits) patch.bossTriage = { at: now, reason: 'its ask was withdrawn: the image it showed was sent back', waitingOn: 'boss' };
      if (!this.patchTask(card.id, patch as Partial<Omit<HiveTask, 'id'>>)) {
        this.appendLog({ kind: 'ask-withdraw-failed', id: card.id, reviewed: reviewedId });
        continue;
      }
      this.appendLog({ kind: 'ask-withdrawn', id: card.id, by: 'harness', reason, reviewed: reviewedId });
      this.send({
        to: 'god', act: 'inform', bossKind: 'ask-dismissed',
        subject: `ASK WITHDRAWN on card ${card.id}: "${card.title ?? card.id}"`,
        body: [
          `Camp took this question off ASK ME; Lime did not answer it. ${reason}`,
          ...closed.map((e) => `  Q: ${String(e.q)}`),
          waits ? 'The card waits for you: ask again with art that passed, or set it to todo.' : 'Ask again once new art passes.'
        ].join('\n')
      }, 'harness');
    }
  } catch (e) {
    this.appendLog({ kind: 'ask-withdraw-failed', id: reviewedId, reviewed: reviewedId, reason: e instanceof Error ? e.message : String(e) });
  }
}
