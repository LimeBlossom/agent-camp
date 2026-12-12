# Claude quota history and activity report

Camp stores observations from the existing Claude meter refresh in its local Electron `userData/claude-quota-history.jsonl`. Each row contains only observation time, source, three meter percentages and reset timestamps, or a limit/missing/error response. Retention is bounded to 90 days. Re-reading an unchanged source does not add duplicate rows. No additional provider request is made. A meter percentage change is an observed change; a changed `resetsAt` is only a provider-reported reset and does not prove the meter reset.

Generate a local date-range report (dates are interpreted in the selected IANA timezone):

```sh
node tools/claude-quota-report.cjs \
  --from 2026-11-20 --to 2026-11-26 \
  --timezone America/Chicago \
  --hive /path/to/hive \
  --quota-history "$CAMP_USER_DATA/claude-quota-history.jsonl"
```

The report pairs quota observations with model picks from `log.jsonl` and cumulative Claude session samples from `cost-ledger.jsonl`. On the existing live usage refresh, the first positive token sample for a Claude agent/session/model writes `inference-confirmed` with `evidence: live-usage-sample`; zero-token samples and launches do not. This confirms successful usage was observed for that session, but the sample time is not necessarily the time of its first model call (for example, after a resumed session). The report joins it to the latest earlier matching model pick for that agent, using that pick's card and assignment reason. Latest cumulative sample per agent/session wins. Picks without usage are shown as `picked-no-confirmed-inference`; usage without a matching card pick is listed under `unattributed`. Missing card/session linkage stays visible as an attribution gap. `quotaStatus` is `missing`, `stale` or `available`; `stale` marks a quota observation older than 15 minutes at report time. `reportedResetChanged` and `percentDelta` are separate evidence.

Run the synthetic fixture through the same formatter with `node tools/claude-quota-report.cjs --fixture test/fixtures/camp-fable-quota-report.json`.

The quota meters are account-wide. They establish timing and correlation, not provider-side per-card consumption. Camp cannot observe usage from Claude Code or other clients outside Camp, nor reliably distinguish subscription from API/promo billing from a zero-cost ledger row. Funding therefore remains `unknown` unless evidence explicitly identifies it. This report is local diagnostic evidence, not a billing reconciliation.

`test/fixtures/camp-fable-quota-report.json` is a small example input and expected-shape reference. It contains synthetic identifiers and no prompts or transcripts.
