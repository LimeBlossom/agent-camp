import type { AskSort, FilterGroup, OriginFilter, TasksSort, WaitingOn } from './tasksFilter';
import type { CREDITS_CARD_MODELS, CreditsCardMode } from './creditsCardRun';
import type { EffortLevel } from './effort';
import type { WaitKind } from './reviewWait';
import type { SidebarTab } from './sidebarTab';
import type { TaskPriority } from './taskPriority';
import type { CardColumn } from './waitingOn';

/** Where the phone has each control of a shared desktop screen, or why it does not (docs/design/phone-parity-check.md).
 *  Read only by test/phone-parity.test.cjs, whose failure message says what to add here. */
export type PhoneEntry = { phone: string } | { notOnPhone: string };

const GAP = 'gap, not decided';

export const CONTROLS: Record<string, PhoneEntry> = {
  'UnsentReplies.move': { phone: 'unsentCard.askDraftKey' },
  'UnsentReplies.discard': { phone: 'unsentCard.setDraft(empty)' },
  'ProjectFilter.setProject(null) on Ask Me': { phone: 'renderAsk.chip' },
  'ProjectFilter.setProject(null) on Backlog': { phone: 'renderBacklog.setBacklogProject' },
  'ProjectFilter.setProject on Ask Me': { phone: 'renderAsk.chip' },
  'ProjectFilter.setProject on Backlog': { phone: 'renderBacklog.setBacklogProject' },
  'AskMeTab.setAskSort': { phone: 'renderAsk.setAskSort' },
  'CardHeader.openTaskDetail on Ask Me': { phone: 'titleLink.openDetail' },
  'CardHeader.openTaskDetail on Backlog': { phone: 'titleLink.openDetail' },
  'AskMeTab.sendToBacklog': { phone: 'askCard.api(/api/backlog)' },
  'AskMeTab.dismiss': { phone: 'askCard.api(/api/dismiss)' },
  'AskMeTab.openTaskDetail': { phone: 'titleLink.openDetail' },
  'AskMeTab.openFile': { notOnPhone: GAP },
  'AskMeTab.answered': { phone: 'askCard.api(/api/answer)' },
  'OpenAskAnswer.setAnswerDraft on Ask Me': { phone: 'composer.setDraft' },
  'OpenAskAnswer.setAnswerDraft on Card detail': { notOnPhone: 'Part of answering on the card: OpenAskAnswer.send on Card detail.' },
  'OpenAskAnswer.send on Ask Me': { phone: 'askCard.api(/api/answer)' },
  'OpenAskAnswer.send on Card detail': { notOnPhone: GAP },
  'OpenAskAnswer.submit(MERGE_ANSWER,true) on Ask Me': { phone: 'askCard.api(/api/answer,text=good)' },
  'OpenAskAnswer.submit(MERGE_ANSWER,true) on Card detail': { notOnPhone: GAP },
  'ResultsTab.openTaskDetail': { phone: 'titleLink.openDetail' },
  'ResultsTab.setAnswerDraft(keyOf)': { phone: 'composer.setDraft' },
  'ResultsTab.setAnswerDraft(reopenKeyOf)': { phone: 'composer.setDraft' },
  'ResultsTab.setAnswerDraft(followUpKeyOf)': { phone: 'composer.setDraft' },
  'ResultsTab.sendReply': { phone: 'resultActions.api(path)' },
  'ResultsTab.closeBox(keyOf)': { phone: 'resultActions.set resultOpen' },
  'ResultsTab.openBox(keyOf,followUp)': { phone: 'resultActions/option followup' },
  'ResultsTab.reopen': { phone: 'resultActions.api(path)' },
  'ResultsTab.followUp': { phone: 'resultActions.api(path)' },
  'ResultsTab.openBox(keyOf,reply)': { phone: 'resultActions/option reply' },
  'ResultsTab.openBox(keyOf,reopen)': { phone: 'resultActions/option reopen' },
  'FeedbackPanel.setNotes': { phone: 'feedbackCard.set notes' },
  'FeedbackPanel.setPicks': { phone: 'feedbackCard.set picks' },
  'FeedbackPanel.act(feedbackSend(noteFor))': { phone: 'feedbackCard.api(/api/feedback/send)' },
  'FeedbackPanel.act(feedbackDismiss)': { phone: 'feedbackCard.api(/api/feedback/dismiss)' },
  'TasksKanban.commitView(clearFilters)': { phone: 'renderTasks.clearTaskFilters' },
  'TasksKanban.commitView(toggleGroup(project))': { notOnPhone: 'Folds the filter group; the phone always shows its filters.' },
  'TasksKanban.commitView(toggleGroup(assignee))': { notOnPhone: 'Folds the filter group; the phone always shows its filters.' },
  'TasksKanban.commitView(toggleGroup(priority))': { notOnPhone: 'Folds the filter group; the phone always shows its filters.' },
  'TasksKanban.commitView(toggleGroup(waiting))': { notOnPhone: 'Folds the filter group; the phone always shows its filters.' },
  'TasksKanban.commitView(toggleGroup(origin))': { notOnPhone: 'Part of the origin filter: TasksKanban.commitView(origin=null).' },
  'TasksKanban.commitView(project=null)': { phone: 'renderTasks/option All Projects' },
  'TasksKanban.commitView(project)': { phone: 'renderTasks.setTaskProject' },
  'TasksKanban.commitView(assignee=null)': { phone: 'renderTasks/option All Assignees' },
  'TasksKanban.commitView(assignee)': { phone: 'renderTasks.setTaskAssignee' },
  'TasksKanban.commitView(assignee=POOL_ASSIGNEE)': { phone: 'renderTasks.setTaskAssignee' },
  'TasksKanban.commitView(assignee=RETIRED_ASSIGNEE)': { notOnPhone: GAP },
  'TasksKanban.commitView(priority=null)': { phone: 'renderTasks/option All Priorities' },
  'TasksKanban.commitView(priority)': { phone: 'renderTasks.setTaskPriority' },
  'TasksKanban.commitView(waiting=null)': { phone: 'renderTasks.setTaskWaiting(empty|_)' },
  'TasksKanban.commitView(waiting)': { phone: 'renderTasks.setTaskWaiting(empty|_)' },
  'TasksKanban.commitView(origin=null)': { notOnPhone: GAP },
  'TasksKanban.commitView(origin=DAILY_REVIEW_KIND)': { notOnPhone: 'Part of the origin filter: TasksKanban.commitView(origin=null).' },
  'TasksKanban.commitView(query)': { phone: 'renderTasks.setTaskQuery' },
  'TasksKanban.commitView(sort)': { phone: 'renderTasks.setTaskSort' },
  'TasksKanban/option default': { notOnPhone: GAP },
  'TasksKanban/option newest': { phone: 'renderTasks/option newest' },
  'TasksKanban/option oldest': { phone: 'renderTasks/option oldest' },
  'TasksKanban.openTaskDetail': { phone: 'titleLink.openDetail' },
  'TasksKanban.dismissTask': { notOnPhone: GAP },
  'TaskDetailOverlay.move': { notOnPhone: GAP },
  'TaskDetailOverlay.assign': { notOnPhone: GAP },
  'TaskDetailOverlay.closeTaskDetail': { phone: 'renderDetail.closeDetail' },
  'TaskDetail.hivePatchTask(priority)': { phone: 'prioPicker.api(/api/priority)' },
  'CardEffortPicker.hivePatchTask(effort=_|undefined)': { notOnPhone: GAP },
  'CardEffortPicker/option (empty)': { notOnPhone: 'Part of the effort picker: CardEffortPicker.hivePatchTask(effort=_|undefined).' },
  'CreditsCardRunControl.setError(null):setOpen': { notOnPhone: 'Part of the credits run: CreditsCardRunControl.handleStart.' },
  'CreditsCardRunControl.setForm(mode)': { notOnPhone: 'Part of the credits run: CreditsCardRunControl.handleStart.' },
  'CreditsCardRunControl.setForm(model)': { notOnPhone: 'Part of the credits run: CreditsCardRunControl.handleStart.' },
  'CreditsCardRunControl.setForm(maxBudgetUsd)': { notOnPhone: 'Part of the credits run: CreditsCardRunControl.handleStart.' },
  'CreditsCardRunControl.setForm(cwd)': { notOnPhone: 'Part of the credits run: CreditsCardRunControl.handleStart.' },
  'CreditsCardRunControl.setOpen(false)': { notOnPhone: 'Part of the credits run: CreditsCardRunControl.handleStart.' },
  'CreditsCardRunControl.handleStart': { notOnPhone: GAP },
  'BacklogTab.openAddForm': { notOnPhone: 'The phone form is always open.' },
  'BacklogTab.setTitle': { phone: 'addRow.set drafts' },
  'BacklogTab.setChosenProject': { phone: 'addRow.api(/api/backlog-add)' },
  'BacklogTab/option (empty)': { notOnPhone: 'The placeholder of the project picker, not a choice.' },
  'BacklogTab.setDetails': { phone: 'addRow.set drafts' },
  'BacklogTab.loadProjects': { notOnPhone: GAP },
  'BacklogTab.saveBacklogItem': { phone: 'addRow.api(/api/backlog-add)' },
  'BacklogTab.cancelAddForm': { notOnPhone: 'The phone form is always open.' },
  'BacklogTab.setEditing(title)': { notOnPhone: 'Part of editing an item: BacklogTab.saveEdit.' },
  'BacklogTab.setEditing(details)': { notOnPhone: 'Part of editing an item: BacklogTab.saveEdit.' },
  'BacklogTab.saveEdit': { notOnPhone: GAP },
  'BacklogTab.cancelEdit': { notOnPhone: 'Part of editing an item: BacklogTab.saveEdit.' },
  'BacklogTab.openFile': { notOnPhone: GAP },
  'BacklogTab.bringBack': { phone: 'renderBacklog.api(/api/unbacklog)' },
  'BacklogTab.openEdit': { notOnPhone: 'Part of editing an item: BacklogTab.saveEdit.' },
  'AgentStrip.setNoteEditId(null)': { notOnPhone: 'Part of the private note: AgentStrip.setAgentNote.' },
  'AgentStrip.setAgentNote': { notOnPhone: GAP },
  'AgentStrip.reorderAgents:setDragId(null)+setOverId(null)': { notOnPhone: GAP },
  'AgentStrip.controlUnhalt': { notOnPhone: GAP },
  'AgentStrip.clearAgentJobsFromTile': { phone: 'agentCard.api(/api/clear-jobs)' },
  'AgentStrip.select': { phone: 'agentCard.set open' },
  'AgentStrip.renameAgent': { notOnPhone: GAP },
  'AgentStrip.openTaskDetail': { phone: 'titleLink.openDetail' },
  'AgentStrip.setNoteEditId': { notOnPhone: 'Part of the private note: AgentStrip.setAgentNote.' },
  'AgentStrip.stoppedAgentFix': { notOnPhone: GAP },
  'AgentNameEditor.setDraft': { notOnPhone: 'Part of renaming: AgentStrip.renameAgent.' },
  'AgentNameEditor.beginEditing': { notOnPhone: 'Part of renaming: AgentStrip.renameAgent.' },
  'AgentStrip.agentSdkStop': { notOnPhone: GAP },
  'AgentStrip.setAddAgentOpen(true)': { notOnPhone: GAP },
  'AgentStrip.toggleRestoreMenu': { notOnPhone: GAP },
  'AgentStrip.setRestoreMenuOpen(false):restoreTeam': { notOnPhone: 'Part of restoring agents: AgentStrip.toggleRestoreMenu.' },
  'AgentStrip.setRestoreMenuOpen(false)': { notOnPhone: 'Part of restoring agents: AgentStrip.toggleRestoreMenu.' },
  'AgentStrip.removeRestorableAgent': { notOnPhone: GAP },
  'AgentDetailPanel.renameAgent': { notOnPhone: GAP },
  'AgentDetailPanel.openTaskDetail': { phone: 'titleLink.openDetail' },
  'AgentDetailPanel.setEditOpen(true)': { phone: 'modelPicker.api(/api/agent-model?id=)' },
  'AgentDetailPanel.setIdeOpen(true)': { notOnPhone: GAP },
  'AgentDetailPanel.openTerminal': { notOnPhone: GAP },
  'AgentDetailPanel.onKill': { notOnPhone: GAP },
  'AgentControlStrip.togglePause': { notOnPhone: GAP },
  'AgentControlStrip.unhalt|halt': { notOnPhone: GAP },
  'AgentHoldButton.setBusy(true):hiveSetAgentHold': { notOnPhone: GAP },
  'AgentControlStrip.setSteer': { notOnPhone: 'Part of steering: AgentControlStrip.sendSteer.' },
  'AgentControlStrip.sendSteer': { notOnPhone: GAP },
  'AgentDetailPanel.setSidebarTab': { notOnPhone: GAP },
  'AgentDetailPanel.updateAgent(lastPrompt):updateAgent(contextTokens=0,contextLimit=undefined,progress=0)+historyAdd(agentId,cwd,text)': { phone: 'agentCard.api(/api/message)' },
  'AgentDetailPanel.setFullscreen': { notOnPhone: GAP },
  'MessageQueueComposer.onDrop': { notOnPhone: 'Part of attaching files: MessageQueueComposer.pickFiles.' },
  'MessageQueueComposer.dismissTerminalPicker:setText': { notOnPhone: 'Closes a picker in the desktop terminal; the phone has no terminal.' },
  'MessageQueueComposer.clearQueue': { notOnPhone: GAP },
  'MessageQueueComposer.releaseQueuedMessage': { notOnPhone: GAP },
  'MessageQueueComposer.removeQueuedMessage': { notOnPhone: GAP },
  'QueuedMessageRow.setExpanded': { notOnPhone: 'Part of the message queue: MessageQueueComposer.releaseQueuedMessage.' },
  'MessageQueueComposer.removeAttachment': { notOnPhone: 'Part of attaching files: MessageQueueComposer.pickFiles.' },
  'MessageQueueComposer.setText': { phone: 'composer.setDraft' },
  'MessageQueueComposer.onPaste': { notOnPhone: 'Part of attaching files: MessageQueueComposer.pickFiles.' },
  'MessageQueueComposer.pickFiles': { notOnPhone: GAP },
  'FreeFlowButton.toggle': { notOnPhone: GAP },
  'FreeFlowButton.toggleHint': { notOnPhone: 'Part of voice input: FreeFlowButton.toggle.' },
  'FreeFlowButton.openExternal(https://console.groq.com/keys)': { notOnPhone: 'Part of voice input: FreeFlowButton.toggle.' },
  'FreeFlowButton.openKeySettings': { notOnPhone: 'Part of voice input: FreeFlowButton.toggle.' },
  'MessageQueueComposer.queueIt': { phone: 'agentCard.api(/api/message)' },
  'AgentDetailPanel.setEditOpen(false)': { phone: 'modelPicker.set modelUi' },
  'DormantAgentPanel.renameAgent': { notOnPhone: GAP },
  'DormantAgentPanel.openTaskDetail': { phone: 'titleLink.openDetail' },
  'DormantAgentPanel.agentSdkStop': { notOnPhone: GAP },
  'DormantAgentPanel.setEditOpen(true)': { phone: 'modelPicker.api(/api/agent-model?id=)' },
  'DormantAgentPanel.retire': { notOnPhone: GAP },
  'DormantAgentPanel.restoreTeam': { notOnPhone: GAP },
  'DormantAgentPanel.setAgentNote': { notOnPhone: GAP },
  'DormantAgentPanel.setEditOpen(false)': { phone: 'modelPicker.set modelUi' }
};

interface Options {
  'AskSortControl/list ASK_SORTS': Record<AskSort, PhoneEntry>;
  'TasksKanban/list PRIORITY_CHIPS': Record<TaskPriority, PhoneEntry>;
  'TaskDetail/list PRIORITY_CHIPS': Record<TaskPriority, PhoneEntry>;
  'TasksKanban/list WAITING_ON': Record<WaitingOn, PhoneEntry>;
  'TasksKanban/list COLUMNS': Record<CardColumn, PhoneEntry>;
  'TasksKanban/list WAIT_KINDS': Record<WaitKind, PhoneEntry>;
  'TaskDetail/list COLUMNS': Record<Exclude<CardColumn, 'review' | 'merging'>, PhoneEntry>;
  'CardEffortPicker/list EFFORT_LEVELS': Record<EffortLevel, PhoneEntry>;
  'CreditsCardRunControl/list CREDITS_CARD_MODES': Record<CreditsCardMode, PhoneEntry>;
  'CreditsCardRunControl/list CREDITS_CARD_MODELS': Record<(typeof CREDITS_CARD_MODELS)[number], PhoneEntry>;
  'SidebarTabs/list TABS': Record<SidebarTab, PhoneEntry>;
  'TasksSort': Record<TasksSort, PhoneEntry>;
  'FilterGroup': Record<FilterGroup, PhoneEntry>;
  'OriginFilter': Record<OriginFilter, PhoneEntry>;
}
export const OPTIONS: Options = {
  'AskSortControl/list ASK_SORTS': {
    'newest': { phone: 'renderAsk/option newest' },
    'oldest': { phone: 'renderAsk/option oldest' },
    'priority': { phone: 'renderAsk/option priority' }
  },
  'TasksKanban/list PRIORITY_CHIPS': {
    'next': { phone: 'renderTasks/option next' },
    'high': { phone: 'renderTasks/option high' },
    'medium': { phone: 'renderTasks/option medium' },
    'low': { phone: 'renderTasks/option low' }
  },
  'TaskDetail/list PRIORITY_CHIPS': {
    'next': { phone: 'prioPicker/option next' },
    'high': { phone: 'prioPicker/option high' },
    'medium': { phone: 'prioPicker/option medium' },
    'low': { phone: 'prioPicker/option low' }
  },
  'TasksKanban/list WAITING_ON': {
    'lime': { phone: 'renderTasks/option lime' },
    'card': { phone: 'renderTasks/option card' },
    'worker': { phone: 'renderTasks/option worker' },
    'progress': { phone: 'renderTasks/option progress' }
  },
  'TasksKanban/list COLUMNS': {
    'todo': { phone: 'renderTasks/option todo' },
    'doing': { phone: 'renderTasks/option doing' },
    'review': { phone: 'renderTasks/option review' },
    'merging': { phone: 'renderTasks/option merging' },
    'blocked': { phone: 'renderTasks/option blocked' },
    'done': { phone: 'renderTasks/option done' }
  },
  'TasksKanban/list WAIT_KINDS': {
    'merge-suite': { notOnPhone: 'A count beside the column name, not a control.' },
    'merge-review': { notOnPhone: 'A count beside the column name, not a control.' },
    'reviewer': { notOnPhone: 'A count beside the column name, not a control.' },
    'boss-review': { notOnPhone: 'A count beside the column name, not a control.' },
    'merge-approval': { notOnPhone: 'A count beside the column name, not a control.' },
    'stranded': { notOnPhone: 'A count beside the column name, not a control.' }
  },
  'TaskDetail/list COLUMNS': {
    'todo': { notOnPhone: 'Part of moving a card: TaskDetailOverlay.move.' },
    'doing': { notOnPhone: 'Part of moving a card: TaskDetailOverlay.move.' },
    'blocked': { notOnPhone: 'Part of moving a card: TaskDetailOverlay.move.' },
    'done': { notOnPhone: 'Part of moving a card: TaskDetailOverlay.move.' }
  },
  'CardEffortPicker/list EFFORT_LEVELS': {
    'low': { notOnPhone: 'Part of the effort picker: CardEffortPicker.hivePatchTask(effort=_|undefined).' },
    'medium': { notOnPhone: 'Part of the effort picker: CardEffortPicker.hivePatchTask(effort=_|undefined).' },
    'high': { notOnPhone: 'Part of the effort picker: CardEffortPicker.hivePatchTask(effort=_|undefined).' },
    'xhigh': { notOnPhone: 'Part of the effort picker: CardEffortPicker.hivePatchTask(effort=_|undefined).' },
    'max': { notOnPhone: 'Part of the effort picker: CardEffortPicker.hivePatchTask(effort=_|undefined).' }
  },
  'CreditsCardRunControl/list CREDITS_CARD_MODES': {
    'readonly': { notOnPhone: 'Part of the credits run: CreditsCardRunControl.handleStart.' },
    'edit': { notOnPhone: 'Part of the credits run: CreditsCardRunControl.handleStart.' }
  },
  'CreditsCardRunControl/list CREDITS_CARD_MODELS': {
    'claude-sonnet-5-6': { notOnPhone: 'Part of the credits run: CreditsCardRunControl.handleStart.' },
    'claude-opus-5-6': { notOnPhone: 'Part of the credits run: CreditsCardRunControl.handleStart.' },
    'claude-haiku-5-5': { notOnPhone: 'Part of the credits run: CreditsCardRunControl.handleStart.' }
  },
  'SidebarTabs/list TABS': {
    'terminal': { notOnPhone: 'Part of the tab row: AgentDetailPanel.setSidebarTab.' },
    'git': { notOnPhone: 'Part of the tab row: AgentDetailPanel.setSidebarTab.' },
    'messages': { notOnPhone: 'Part of the tab row: AgentDetailPanel.setSidebarTab.' },
    'traces': { notOnPhone: 'Part of the tab row: AgentDetailPanel.setSidebarTab.' }
  },
  'TasksSort': {
    'default': { notOnPhone: 'See TasksKanban/option default.' },
    'newest': { phone: 'renderTasks/option newest' },
    'oldest': { phone: 'renderTasks/option oldest' }
  },
  'FilterGroup': {
    'project': { phone: 'renderTasks.setTaskProject' },
    'assignee': { phone: 'renderTasks.setTaskAssignee' },
    'priority': { phone: 'renderTasks.setTaskPriority' },
    'waiting': { phone: 'renderTasks.setTaskWaiting(empty|_)' },
    'origin': { notOnPhone: 'See TasksKanban.commitView(origin=null).' }
  },
  'OriginFilter': {
    'daily-review': { notOnPhone: 'See TasksKanban.commitView(origin=null).' }
  }
};

export const PHONE_ONLY: Record<string, string> = {
  'renderTasks.setTaskStatus(empty|_)': GAP,
  'renderTasks.setTaskStatus(empty)': 'The All chip of the status filter: renderTasks.setTaskStatus(empty|_).',
  'renderTasks/option status': GAP,
  'renderTasks/option started': GAP,
  'renderTasks/option finished': GAP,
  'renderTasks.setTaskSortDir(asc|desc)': GAP,
  'secretField.api(/api/secret)': GAP,
  'agentCard.loadTail': 'The desktop agent panel shows the live terminal.',
  'makePagingBar.setTaskPage': GAP,
  'renderTasks.setMergeOnly': 'The desktop has it in the title bar.',
  'projectFocusNode.setProjectFocus': 'The desktop has it in the title bar.',
  'projectSwitchesNode.setProjectSwitch(allOn=true)': 'The desktop has it in the title bar.',
  'projectSwitchesNode.setProjectSwitch(project,on)': 'The desktop has it in the title bar.',
  'projectSwitchesNode.setProjectSwitch(only)': 'The desktop has it in the title bar.',
  'restartNode.setRestart(true,restart)': 'The desktop has it in the title bar.',
  'restartNode.setRestart(true,shutdown)': 'The desktop has it in the title bar.',
  'restartNode.setRestart(false,null)': 'The desktop has it in the banner above every screen.',
  'feedbackCard/option Boss decides': 'The first row of the agent picker: feedbackCard.set picks.',
  'feedbackCard.api(/api/feedback/note)': 'Saves the note on leaving the field, as the desktop does: feedbackCard.set notes.',
  'askCard.set prioOpen': 'Folds the priority reasons, which the desktop shows on hover.',
  'modelPicker.api(/api/agent-model)': 'The desktop has it in the Edit agent window.',
  'modelPicker.set ui': 'The desktop has it in the Edit agent window.',
  'modelPicker/option Switch to...': 'The desktop has it in the Edit agent window.',
  'tierBox.api(/api/clear-pin)': 'The desktop has it in the Edit agent window.'
};

/** Display-only items, which no finder can see. */
export const BADGE_GAPS: Record<string, string> = {
  'Ask Me: blocking N list': GAP,
  'Ask Me: earlier answers count': GAP,
  'Ask Me: ask age': GAP,
  'Ask Me: worker nickname': GAP,
  'Results: sent, filed or reopened confirmation': GAP,
  'Results: result age': GAP,
  'Tasks: row id, difficulty, effort and send-backs': GAP,
  'Card detail: steps': GAP,
  'Card detail: snip images': GAP,
  'Card detail: vault pass state': GAP,
  'Card detail: worker nickname': GAP,
  'Card detail: started, finished, updated and shelved times (phone only)': GAP,
  'Agents: context gauge': GAP,
  'Agents: why idle or stopped': GAP,
  'Agents: project and role': GAP
};
