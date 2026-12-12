# Fresh sessions at card handoff

Trigger: a worker reports done, a card this session worked is blocked awaiting boss merge (or done), its brief is present, and memory.md has been updated during this session. Evaluate only after Stop/Codex task_complete and the existing four-second settling delay; revalidate before closing. A doing card, new input, permission prompt, queued message/draft, hold or closing time prevents teardown.

Rule: use a fresh session at every completed-card boundary, including the last card. This extends the existing fresh-per-next-card policy rather than adding a second compaction path. With no next work, park dormant; later mail or assignment wakes it with memory.md, the card brief and the usual difficulty/model/effort selection. We deliberately avoid a context threshold or guessing whether titles are related: neither is needed when each card already promises a fresh session. Existing in-card context-trigger compaction and standup behavior remain unchanged.

Risks: a premature done message must not close an active turn; both durable handoff and the stopped state are required. Delayed outbox delivery must still work after Stop. A fresh wake must forget completion markers so archived cards cannot cause restart loops. Follow-up questions read the saved brief rather than the old transcript. Keep-running/spawn-request sessions retain their existing opt-out.

Overlap: camp-restart-worker-compact-150k is deployment of the already-merged in-card threshold, not this missing last-card handoff. No second threshold change or live app restart is included; the Boss can deploy both together.

## Resident workers (Turtwig)

Opt-in: `residentAgents` in config (standing policy for Turtwig, Lime 2026-12-01). An opted-in resident worker starts once and stays on the same PTY across idle periods and card boundaries instead of closing at card handoff, closing-time idle park, or `hive:modelCheck`. Next cards prepare their git clone/branch in place (`prepareResidentCard`) before nudging the resident session, while explicit checkpoints (`testsReady`/`stepDone`), rework, operator `pty:kill`, Boss restart, crash recovery, the local-only jail, the inference-only relay, and independent merge review remain unchanged.

In-place compaction: when measured context crosses `contextTrigger.compact`, main triggers compaction at a real `Stop` turn boundary. Both scheduling and actual PTY delivery gate on `hive:canCompact`, which requires `TodoNudger.canCompact` (real `Stop` or post-compaction idle, never mid-turn or startup or PTY silence) and zero in-flight local inference relay requests, with the existing `/compact` token latch and per-PTY queue binding (`forPtyId`) intact.

Ollama model residency: verified against Ollama v0.40.19 (`anthropic/anthropic.go` and `server/sched.go`). The Anthropic `/v1/messages` route does not propagate `keep_alive`, and native `/api/generate` runner leases key by `ModelPath`, which Boss fallback and Turtwig share via `triage-local`. The local relay therefore remains strictly inference-only; dedicated model isolation or an explicit shared host lease is tracked separately.
