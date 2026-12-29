# Phone parity check: a desktop control cannot ship while the phone lacks it

Card: camp-phone-desktop-parity-check. Audited at 7ed13d9603. No screen changes in this card.

## Decision
One record, `src/shared/phoneParity.ts`, says for every control on a shared desktop screen where the phone has it, or why not. One test, `test/phone-parity.test.cjs`, reads the React source with the TypeScript parser (already a dependency), lists the controls, and fails on any that the record lacks. Nothing imports the record at runtime.

| Guard | Used for | How it fails |
|---|---|---|
| (a) one shared list both render | Ask Me sort: `ASK_SORTS` and `SORT_LABELS`, already injected into the phone script | a sort added to the list appears on both |
| (b) typed record | option values: `Record<AskSort, PhoneEntry>`, `Record<TasksSort, ...>`, `Record<FilterGroup, ...>`, `Record<WaitingOn, ...>`, `Record<OriginFilter, ...>`, `Record<TaskPriority, ...>` | a missing value is a type error, which `test/typecheck.test.cjs` turns into a failing test; test 6 checks that the records stay strict |
| (c) source finder | every button, select, input, filter chip and action | the id is not in the record |

(a) is not extended to the other screens here. Tasks sorts differ on the two sides (below), so one list would change what a screen does, and that is Lime's call. The phone script is a string, so types cannot reach it. (b) and (c) close that by checking evidence.

## The record
```ts
export type PhoneEntry = { phone: string } | { notOnPhone: string };
```
- `phone` is the id of a control on the phone page, such as `askCard.api(/api/dismiss)` or `renderAsk/option priority`. The test lists the phone's controls from the rendered `PHONE_PAGE` script (below). A claim whose control is gone fails, so deleting the phone's sort chips fails even though the injected `ASK_SORTS` text is still in the page.
- Every phone control must be claimed by an entry or listed in `PHONE_ONLY`. So when the phone gains something marked `notOnPhone`, the unclaimed phone control fails until the entry is changed to `phone`, and from then on its removal fails too.
- `notOnPhone` is a written reason. Blank fails.
- `gap, not decided` is the reason on every gap from this audit. The test holds the exact list of ids that may carry it, not a count: a new id fails, a closed gap fails until its line is deleted from the list, and a swap fails on both.
- `PHONE_ONLY` lists what the phone has and the desktop screen lacks, with the same reason. `BADGE_GAPS` does the same for display-only items.

## How the finder works
Roots, one per screen:

| Screen | Root components |
|---|---|
| Ask Me | `AskMeTab` (the second desktop layout, `DesktopAskMe`, renders the same one) |
| Results | `ResultsTab` |
| Feedback | `FeedbackPanel` |
| Tasks | `TasksKanban` |
| Card detail | `TaskDetailOverlay` |
| Backlog | `BacklogTab` |
| Agents | `AgentStrip`, `AgentDetailPanel`, `DormantAgentPanel` |

Feedback and Backlog are on both today, though the card did not name them.

1. From each root, follow the JSX tags it renders into their own files, so a control in a new child component is found.
2. Stop at a short list of components, each with a reason: generic parts (`PixelButton`, `PixelBadge`, `MarkdownPreview`), whole other screens (`CommandCenterPanel`, `GitTab`, `FilesTab`), terminals, and `EditAgentModal`. A handler passed to a stopped component still counts. A component with a list or an action of its own is not a generic part: `AnswerBox`, `MergeProgressStrip` and `SidebarTabs` are entered.
3. A control is any `on...` attribute except hover, drag-over, focus and key noise; a press such as `onPointerDown` counts. A child that only passes its own prop up (`onClick={onClick}`, `onChange(s)`) is skipped, because the caller is counted. A child that writes the value itself (`onChange('score')`) is counted, because the caller does not show it. On a root there is no counted caller, so the pass-up is counted there.
4. Its id is the component plus the first call, every value written in its arguments, at any depth (`commitView(assignee=RETIRED_ASSIGNEE)`, `commitView(sort=priority)`, `commitView(toggleGroup(origin))`), its other statements, and any `window.cth` call: `AskMeTab.dismiss`, `ResultsTab.openBox(keyOf,reply)`, `FeedbackPanel.act(feedbackDismiss)`. A choice with one variable side shows it as `_`: `setTaskWaiting(empty|_)`. Ids carry no line numbers, so moving code does not break them.
5. `LIST.map(...)` over an upper-case constant and `<option value="x">` give option values, checked against the typed records. A mapped constant with no typed record fails. When the list is written out and mapped whole, each value is also compared with its record, so the message for a new value names the phone file; for the rest the type error stands alone.
   Their records are `OPTIONS['<list id>']`, such as `OPTIONS['TasksKanban/list WAITING_ON']`. Unions no list maps (`TasksSort`, `FilterGroup`, `OriginFilter`) are keyed by type name.
6. A record id the finder no longer sees fails as stale, so a rename cannot leave a dead entry.
7. A component on two shared screens gets one id per screen (`OpenAskAnswer.send on Card detail`): the phone's claim for one screen says nothing about the other.

A scratch prototype of steps 1 to 5 ran on this tree: about 120 ids over the seven screens, with every component resolved. Two fixes it showed are in the rules above: the `window.cth` part of step 4 (Send and Dismiss on Feedback both read as `act`) and the root rule in step 3. `DormantAgentPanel` was not in that run.

### The phone side
The phone script is plain JavaScript in a string, so the same parser reads it from the rendered `PHONE_PAGE`. It starts at the tab render functions and follows the functions they use, so a function nobody calls does not count. A control is an `onclick` or `onchange` assignment, named by its function plus its `api(...)` route or first call: `renderTasks.setTaskProject`. A list that is looped over to draw controls gives one id per value, read from the script's own list, and a fixed `el('option', ...)` gives one id. A builder that only calls the handler it is given (`composer`, `chip`) counts for each function that uses it, and a fixed value in the request body is part of the id (`askCard.api(/api/answer,text=good)`). This tree has 84 ids.

## The 658 case
Run on the source at 16025041e, the desktop finder finds `AskSortControl/list ASK_SORTS`, whose values include `priority`. The phone page there loops over `DATE_SORTS`, so it has no `renderAsk/option priority`. With no entry the test fails; with a false `phone` claim it fails because that control does not exist.

## Failure message
```
AskMeTab.snooze (src/renderer/src/components/AskMeTab.tsx:360) is on the desktop Ask Me screen only.
Add it to the phone in src/main/phonePage.ts (renderAsk, askCard), then add to src/shared/phoneParity.ts:
  'AskMeTab.snooze': { phone: '<id of the phone control>' }
If the phone should not have it: { notOnPhone: '<why>' }
```

## Tests (step 2)
Each works on in-memory copies of the sources. Test names start with `parity:`.
1. The current tree passes: every desktop id and option has an entry, no entry is stale, every `phone` id exists, and every phone control is claimed or in `PHONE_ONLY`.
2. A button added to `AskMeTab` alone fails, and the message names `src/main/phonePage.ts`. The same for a filter chip in `TasksKanban`, a static sort `<option>`, and a button in a new child component.
3. Two buttons that differ only in their `window.cth` call, or only in a value they set, get two ids, and the new one fails. The same holds for a value a child component writes itself.
4. A handler a root component only passes up is found, and fails with no entry. The same pass-up in a child is not counted twice.
5. The 658 case, from short fixtures of the 16025041e source (CI may have a shallow clone): fails with no entry, and fails with a false claim.
6. The type checker itself runs, with a value added in memory to each union in turn: `AskSort`, `TasksSort`, `FilterGroup`, `WaitingOn`, `OriginFilter`, `TaskPriority`, `SidebarTab`. Each must give a type error in `phoneParity.ts`. A record loosened to `Partial` or to string keys gives none, so this test fails.
7. Phone control lost: the Ask Me sort row deleted while `ASK_SORTS` stays injected, a handler removed, and a function no longer called each fail and name the entry.
8. Phone control gained: a Retired option added to the phone while its entry says `gap, not decided` fails and names the entry list.
9. A blank reason and a stale id each fail.
10. A tab added to the agent detail panel, a sort added to `ASK_SORTS`, and a button added inside `AnswerBox` each fail and name `src/main/phonePage.ts`.
11. Gap list: one more gap, one closed gap still listed, and a swap of one for the other each fail.

## Limits
- The phone side is read, not run: a control that is built but never put on the page is not caught here. `test/phone-ask-priority.test.cjs` renders the Ask Me sorts and does catch it there.
- A control added inside `MarkdownPreview`, which draws the same links and images for any text, is not seen.
- Options the phone gets from the server as data (assignee names, projects) are not in the script, so a change to those is not seen.
- Badges and other display-only items have no handler, so the finder cannot see a new one. They are recorded from this audit only.
- A second button that calls the same function with the same literals has the same id and is not flagged.
- A changed behavior behind an existing id is not seen.

## Audit
"Yes" means both have it. Gaps are for Lime to decide.

### Ask Me
| Item | Desktop | Phone |
|---|---|---|
| Project chips; sort Newest, Oldest, Priority | yes | yes |
| Answer, Merge, Dismiss, Backlog, open card | yes | yes |
| Unsent reply: move, discard | yes | yes |
| Score badge, difficulty, assignee, relations, asked time | yes | yes |
| Open a file linked in the question | yes | **no** (media only) |
| "Blocking N" list, earlier-answers count, age of the ask, card nickname | yes | **no** |
| Paste a key into a field | **no** (notice only) | yes |

### Results
| Item | Desktop | Phone |
|---|---|---|
| Reply, Reopen, Make follow-up card, open card, "new" badge | yes | yes |
| Sent, filed or reopened confirmation; age | yes | **no** (errors only) |

### Feedback
| Item | Desktop | Phone |
|---|---|---|
| Note, agent picker, Send to agent, Dismiss | yes | yes |

### Tasks
| Item | Desktop | Phone |
|---|---|---|
| Filters: project, assignee, priority, waiting on; search; clear | yes | yes |
| Sort Newest, Oldest | yes | yes |
| Sort Default (board order) | yes | **no** |
| Filter by origin (daily review) | yes | **no** (badge only) |
| Retired option in the assignee filter | yes | **no** (lists every assignee id instead) |
| Dismiss a card from the board | yes | **no** |
| Card id, difficulty, effort, send-backs on a row | yes | **no** |
| Sort by Status, Start date, Finished date, with direction | **no** | yes |
| Status filter, pages | **no** (columns instead) | yes |
| Project focus, merge-only switch | **not on this screen** (top bar, banner) | yes |

### Card detail
| Item | Desktop | Phone |
|---|---|---|
| Priority, description, models, focus, relations, questions, close | yes | yes |
| Answer or Merge an open ask | yes | **no** (Ask Me only) |
| Move status, Assign, set effort | yes | **no** |
| Credits card run | yes | **no** |
| Steps, snip images, vault pass state, nickname | yes | **no** |
| Started, finished, updated, shelved times | **no** (created only) | yes |

### Backlog
| Item | Desktop | Phone |
|---|---|---|
| Add (title, project, details), Bring back, project chips, open card | yes | yes |
| Edit an item | yes | **no** |
| Retry when projects fail to load | yes | **no** (form is hidden) |
| Open a linked file | yes | **no** |

### Agents
| Item | Desktop | Phone |
|---|---|---|
| Name, status, model, current card, jobs, Clear jobs, send a message | yes | yes |
| Change model, clear a model pin | yes (Edit window) | yes |
| Rename, private note, reorder | yes | **no** |
| Pause tools, stop after step, steer, hold deliveries, resume a halted agent | yes | **no** |
| Kill, stop SDK agent, start, retire, add, restore team | yes | **no** |
| Message queue: release, remove, clear, attach files, voice | yes | **no** |
| IDE, terminal, fullscreen, side tabs | yes | **no** |
| Context gauge, why idle, why stopped, project, role | yes | **no** |
| Restart or shut down when idle | **not on this screen** (banner) | yes |
