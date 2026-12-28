# Stall ladder (card 2233): Camp handles stalled agents itself

Before this change `runNoProgressBeat` (src/main/stallBeat.ts, now removed) mailed the Boss "No model progress: <agent>" once per stall window.
The ladder (src/main/stallLadder.ts) replaces that mail with Camp-side action; the Boss is mailed only when every rung failed.

## States (per agent, `StallLadder` in src/main/stallLadder.ts, pure, injected clock)

| state | meaning | entered when | next after `rungMs` quiet |
| --- | --- | --- | --- |
| ok | no stall | no pending work, or any activity newer than the stall's | - |
| stalled | NoProgressWatch fired and the reason check confirmed a stall | first fire | nudge |
| nudged | one inbox/todo nudge typed (live) | rung 1 done | restart |
| restarted | session ended and woken fresh on its current card (handoff written) | rung 2 done | release |
| released | its unstarted todo cards were returned to the pool (assignee cleared, assignment pool); a doing card stays | rung 3 done | escalated |
| escalated | all three failed: ONE mail to the Boss, then silent until the agent shows activity | rung 3 + `rungMs` still quiet | - |

Any real work/model activity (`lastWorkAt`, `modelActivityAt`) newer than the stall's returns the agent to ok and clears the ladder; `session.atMs` gives a fresh normal session a startup window while `ok`, but does not reset an active stall episode after rung 2 restarts the session.
`rungMs` is 10 minutes (the existing NO_PROGRESS_MS), so the full ladder takes 40 minutes before the Boss is told.

## Paths

- **Long job running** (Unity request queued/running via `unityBroker.waitingCardIds`): counts as progress. Those cards are dropped from `noProgressPendingWork` and skipped by `unstartedTodoCardIds`, so if an agent has no other pending work `pending` is `null` and the ladder holds at `ok`.
- **Agent busy on another card**: its activity advances, so the watch resets and the ladder never starts. A stall with a doing card never releases that card, only unstarted todo cards (rung 3).
- **Dormant agent** (no live session): there is nothing to nudge, so rung 1 is skipped: the first action is the fresh wake (rung 2), then release.
- **Undelivered nudge** (card 2289): when rung 1 types nothing (no pty, or the todo nudger withholds every card and there is no mail), the nudge rung is not spent: a `stall-nudge-undelivered` row is logged instead of the `nudge` rung and the restart runs at once.
- **Paused agents** include agents on hold, agents in closing time, and terminal agents with a switch or checkpoint restart pending. The ladder resumes after the hold clears.
- **Held at a usage limit**: no rung and no mail until the hold's reset time passes or the hold clears (`activeLimitHold` in src/shared/limitHold.ts, which `restart_agent` and the standup and floor text also read). A headless wake running now is judged without that wait, as on the fleet row. The quiet window then starts fresh. If the limit still stands after the reset time, the stall goes straight to the single Boss mail, since a restart cannot fix it.
- **Boss agent**: never restarted or released; keeps its self-addressed wake mail. A Boss whose CLI has died is not the ladder's job: `checkBossAlive` (src/main/mainBeats.ts, `BossRespawnWatch` in src/main/bossRespawn.ts) asks the renderer to respawn it after a minute with no live PTY, spawn or headless wake.

## Side effects (injected, so tests need no Electron)

`nudge(id, pending)`: the existing guarded todo/inbox nudge. `restart(id, reason)`: `agentRestarter.restart` with force:true (handoff, kill tree, fresh session). `release(id, cardIds)`: patch each unstarted todo card to pool, clearing assignee, via the hive task-patch path. `escalate(id, summary)`: the old noProgressMail. Every rung appends a log row (`stall-ladder` kind with agentId, rung).

## Digest instead of Boss to-do

Hourly standup and heartbeat missions (config.ts:83-87, 134-137) are reworded to a digest of what Camp already did (ladder rungs taken, escalations) and no longer ask the Boss to chase stalled agents. Build/restart failure mail from campBuildQueue.ts:54 and restartPending.ts files a card to the pool instead of mailing the Boss; the campRestart.ts watchdog (own process, no hive handle) writes a failure drop (campFailureDrop.ts) that Camp files as a card, and mails the Boss only if the drop cannot be written.

## Token cost

Removes one Boss (Opus) wake per stall per agent. Adds one worker nudge and at most one fresh worker session per stall episode. Net: lower.
