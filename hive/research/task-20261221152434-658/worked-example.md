# ASK ME priority: worked example (card 658)

Shipped weights: timing 30/20/12/6 within 3/7/14/40 days, importance next 40 / high 30 / medium 20 / low 10,
+15 for a merge ask, 6 per blocked card (the card itself counts) capped at 36. Age is never an input.

| ask | timing | importance | merge | blocked | score | breakdown |
|---|---|---|---|---|---|---|
| task-20261205183501-1952 (approve merge) | 0 | 20 | 15 | 6 | 41 | medium · merge · blocks 1 |
| task-20261221132824-648 (approval before merge) | 0 | 30 | 0 | 6 | 36 | high · blocks 1 |
| wwr-content-pipeline | 0 | 20 | 0 | 6 | 26 | medium · blocks 1 |
| task-20261211074734-4406 (top ask, libvirt merge) | 0 | 20 | 15 | 24 | 59 | medium · merge · blocks 4 |

Ranking notes from the 76 real open asks on 2026-12-21:
- No open ask has a deadline or park date, so timing is 0 for all of them.
- 648 holds finished work but is not flagged merge (no matching approveAction), so it ranks 18th at 36,
  below ten medium merges (41) and two medium yes/no asks that block 3 cards (38).

Stills (Newest, Priority, badge hover crop) are in the hive research folder for this card.
