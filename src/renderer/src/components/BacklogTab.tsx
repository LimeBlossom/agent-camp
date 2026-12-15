import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PixelButton } from './PixelButton';
import { useStore } from '@/store/store';
import { MarkdownPreview } from '@/markdown/MarkdownPreview';
import { siblingRoots } from '@/markdown/mdLinks';
import { useRtl } from '@/i18n/useDirection';
import { type HiveTask, openQuestion } from './TasksKanban';
import { CardHeader, dependentsTree, parse, ProjectFilter, StuckList, useCardFiles, useProjectFilter } from './AskMeTab';
import {
  buildBacklogEditPatch,
  isBacklogged,
  MAX_BACKLOG_DETAILS,
  MAX_BACKLOG_TITLE,
  pickDefaultBacklogProject,
  type BacklogAddError,
  unbacklogMailBody,
  unbacklogPatch
} from '@shared/backlog';

/**
 * BACKLOG: cards Lime shelved for later (shared/backlog.ts), grouped by project
 * the same way ASK ME is. "Bring back" clears the shelf mark and tells the Boss,
 * which re-plans the card. Adding directly from here creates a shelved card
 * (blocked + backloggedAt) and wakes nobody.
 */

const POLL_MS = 5000;
const PROJECT_KEY = 'cth.backlogProject';

type ProjectLoad =
  | { status: 'loading' | 'failed' }
  | { status: 'ready'; projects: string[] };

function shelvedMs(t: HiveTask): number {
  const ms = Date.parse(t.backloggedAt ?? '');
  return Number.isNaN(ms) ? 0 : ms;
}

export function BacklogTab() {
  const { t: translate } = useTranslation();
  const rtl = useRtl();
  const { rootsFor, openFile } = useCardFiles();
  const agents = useStore((s) => s.agents);
  const restorable = useStore((s) => s.restorableAgents);
  const [tasks, setTasks] = useState<HiveTask[]>([]);
  const [projectLoad, setProjectLoad] = useState<ProjectLoad>({ status: 'loading' });
  const projectsRequest = useRef(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  const [chosenProject, setChosenProject] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<BacklogAddError | null>(null);
  const [editing, setEditing] = useState<{ id: string; title: string; details: string } | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<BacklogAddError | null>(null);

  const refresh = useCallback(async () => {
    try { setTasks(parse(await window.cth.hiveTasks())); } catch { /* keep last good */ }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => () => { projectsRequest.current++; }, []);

  const nameFor = (id?: string): string | undefined =>
    id ? (agents.find((a) => a.id === id)?.name ?? restorable.find((a) => a.id === id)?.name ?? id) : undefined;

  const all = tasks.filter(isBacklogged).sort((a, b) => shelvedMs(b) - shelvedMs(a));
  const filter = useProjectFilter(PROJECT_KEY, all);
  const { project, shown } = filter;
  const validProjects = projectLoad.status === 'ready' ? projectLoad.projects : [];
  const formProject = chosenProject ?? pickDefaultBacklogProject(project, validProjects);
  const projectsUnavailable = projectLoad.status === 'failed' ||
    (projectLoad.status === 'ready' && !validProjects.length);
  const editErrorLimit = editError === 'titleTooLong' ? MAX_BACKLOG_TITLE :
    editError === 'detailsTooLong' ? MAX_BACKLOG_DETAILS : undefined;
  const formErrorLimit = formError === 'titleTooLong' ? MAX_BACKLOG_TITLE :
    formError === 'detailsTooLong' ? MAX_BACKLOG_DETAILS : undefined;

  const loadProjects = async () => {
    const request = ++projectsRequest.current;
    setProjectLoad({ status: 'loading' });
    try {
      const projects = await window.cth.hiveProjects();
      if (request === projectsRequest.current) {
        setProjectLoad(Array.isArray(projects) ? { status: 'ready', projects } : { status: 'failed' });
      }
    } catch {
      if (request === projectsRequest.current) setProjectLoad({ status: 'failed' });
    }
  };

  const openAddForm = () => {
    setChosenProject(null);
    setFormError(null);
    setAdding(true);
    void loadProjects();
  };

  const cancelAddForm = () => {
    projectsRequest.current++;
    setAdding(false);
    setTitle('');
    setDetails('');
    setFormError(null);
  };

  const saveBacklogItem = async () => {
    if (saving || !validProjects.length) return;
    const trimmedTitle = title.trim();
    const selectedProject = formProject.trim();
    if (!trimmedTitle) {
      setFormError('titleRequired');
      return;
    }
    if (!validProjects.includes(selectedProject)) {
      setFormError('projectRequired');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const result = await window.cth.hiveAddBacklogItem({
        title: trimmedTitle,
        details: details.trim() || undefined,
        project: selectedProject
      });
      if (!result.ok) {
        setFormError(result.code);
        if (result.code === 'projectRequired') {
          setChosenProject('');
          void loadProjects();
        }
        return;
      }
      setTitle('');
      setDetails('');
      setAdding(false);
      await refresh();
    } catch {
      setFormError('addError');
    } finally {
      setSaving(false);
    }
  };

  const openEdit = (task: HiveTask) => {
    setEditing({ id: task.id, title: task.title, details: (task.description ?? '').trim() });
    setEditError(null);
  };

  const cancelEdit = () => {
    setEditing(null);
    setEditError(null);
  };

  const saveEdit = async () => {
    if (!editing || editSaving) return;
    const built = buildBacklogEditPatch({ title: editing.title, details: editing.details });
    if (!built.ok) {
      setEditError(built.code);
      return;
    }
    setEditSaving(true);
    setEditError(null);
    try {
      const result = await window.cth.hivePatchTask(editing.id, built.patch);
      if (!result.ok) throw new Error('edit patch failed');
      setEditing(null);
      await refresh();
    } catch {
      setEditError('addError');
    } finally {
      setEditSaving(false);
    }
  };

  const bringBack = async (task: HiveTask) => {
    if (busy) return;
    setBusy(task.id);
    try {
      const result = await window.cth.hivePatchTask(task.id, unbacklogPatch());
      if (!result.ok) throw new Error('unbacklog patch failed');
      await refresh();
      await window.cth.hiveSend({
        to: 'god',
        act: 'inform',
        subject: `BACK FROM BACKLOG: "${task.title}"`,
        body: unbacklogMailBody(task.title, task.id)
      }, 'human');
    } catch { /* the card stays shelved, so the user can retry */ }
    setBusy(null);
  };

  const fieldStyle = {
    width: '100%',
    boxSizing: 'border-box' as const,
    padding: '6px 8px',
    fontFamily: 'var(--cth-font-mono)',
    fontSize: 13,
    background: 'var(--cth-paper-200)',
    color: 'var(--cth-ink-900)',
    border: '1px solid var(--cth-ink-300)',
    outline: 'none'
  };

  return (
    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', background: 'var(--cth-paper-200)', padding: 10, display: 'flex', flexDirection: 'column', gap: 10, fontFamily: 'var(--cth-font-mono)' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <ProjectFilter filter={filter} total={all.length} />
        {!adding && (
          <PixelButton variant="primary" size="sm" onClick={openAddForm}>
            {translate('backlog.addButton')}
          </PixelButton>
        )}
      </div>
      {adding && (
        <div
          style={{
            background: 'var(--cth-paper-100)',
            boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 8
          }}
          onKeyDown={(e) => { if (e.key === 'Escape' && !saving) cancelAddForm(); }}
        >
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              type="text"
              autoFocus
              dir={rtl ? 'auto' : undefined}
              maxLength={MAX_BACKLOG_TITLE}
              value={title}
              disabled={saving}
              placeholder={translate('backlog.titlePlaceholder')}
              onChange={(e) => { setTitle(e.target.value); if (formError) setFormError(null); }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveBacklogItem(); } }}
              style={{ ...fieldStyle, flex: '1 1 220px' }}
            />
            <select
              aria-label={translate('backlog.projectLabel')}
              value={formProject}
              disabled={saving || validProjects.length === 0}
              onChange={(e) => { setChosenProject(e.target.value); if (formError) setFormError(null); }}
              style={{ ...fieldStyle, width: 'auto', minWidth: 140 }}
            >
              {!formProject && validProjects.length > 0 && (
                <option value="" disabled>{translate('backlog.projectLabel')}</option>
              )}
              {validProjects.map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
          </div>
          <textarea
            rows={3}
            dir={rtl ? 'auto' : undefined}
            maxLength={MAX_BACKLOG_DETAILS}
            value={details}
            disabled={saving}
            placeholder={translate('backlog.detailsPlaceholder')}
            onChange={(e) => { setDetails(e.target.value); if (formError) setFormError(null); }}
            style={{ ...fieldStyle, resize: 'vertical' }}
          />
          {projectLoad.status === 'loading' && (
            <div role="status">{translate('backlog.loadingProjects')}</div>
          )}
          {projectsUnavailable && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div role="alert">
                {projectLoad.status === 'failed' ? translate('backlog.loadProjectsError') : translate('backlog.noProjects')}
              </div>
              <PixelButton size="sm" onClick={() => void loadProjects()}>
                {translate('backlog.retryProjects')}
              </PixelButton>
            </div>
          )}
          {formError && (
            <div role="alert" style={{ fontSize: 12, color: 'var(--cth-danger, #b42318)' }}>
              {translate(`backlog.${formError}`, { max: formErrorLimit })}
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <PixelButton variant="primary" size="sm" disabled={saving || validProjects.length === 0} onClick={() => void saveBacklogItem()}>
              {saving ? translate('backlog.saving') : translate('backlog.save')}
            </PixelButton>
            <PixelButton size="sm" disabled={saving} onClick={cancelAddForm}>
              {translate('backlog.cancel')}
            </PixelButton>
          </div>
        </div>
      )}
      {shown.length === 0 && (
        <div style={{ textAlign: 'center', padding: '24px 12px', color: 'var(--cth-ink-500)', fontSize: 12 }}>
          {project && all.length > 0 ? translate('backlog.emptyProject', { project }) : translate('backlog.empty')}
        </div>
      )}
      {shown.map((t) => {
        const open = openQuestion(t);
        const description = (t.description ?? '').trim();
        const roots = (text: string) => [...rootsFor(t), ...siblingRoots(rootsFor(t), text)];
        return (
          <div key={t.id} style={{ background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', display: 'flex', flexDirection: 'column' }}>
            <CardHeader task={t} assignee={nameFor(t.assignee)} />
            <div style={{ padding: 9, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {editing?.id === t.id ? (
                <div
                  style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
                  onKeyDown={(e) => { if (e.key === 'Escape' && !editSaving) cancelEdit(); }}
                >
                  <input
                    type="text"
                    autoFocus
                    dir={rtl ? 'auto' : undefined}
                    maxLength={MAX_BACKLOG_TITLE}
                    value={editing.title}
                    disabled={editSaving}
                    placeholder={translate('backlog.titlePlaceholder')}
                    onChange={(e) => { setEditing({ ...editing, title: e.target.value }); if (editError) setEditError(null); }}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveEdit(); } }}
                    style={fieldStyle}
                  />
                  <textarea
                    rows={3}
                    dir={rtl ? 'auto' : undefined}
                    maxLength={MAX_BACKLOG_DETAILS}
                    value={editing.details}
                    disabled={editSaving}
                    placeholder={translate('backlog.detailsPlaceholder')}
                    onChange={(e) => { setEditing({ ...editing, details: e.target.value }); if (editError) setEditError(null); }}
                    style={{ ...fieldStyle, resize: 'vertical' }}
                  />
                  {editError && (
                    <div role="alert" style={{ fontSize: 12, color: 'var(--cth-danger, #b42318)' }}>
                      {translate(`backlog.${editError}`, { max: editErrorLimit })}
                    </div>
                  )}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <PixelButton variant="primary" size="sm" disabled={editSaving} onClick={() => void saveEdit()}>
                      {editSaving ? translate('backlog.saving') : translate('backlog.save')}
                    </PixelButton>
                    <PixelButton size="sm" disabled={editSaving} onClick={cancelEdit}>
                      {translate('backlog.cancel')}
                    </PixelButton>
                  </div>
                </div>
              ) : (<>
              {open && (
                <div dir={rtl ? 'auto' : undefined} style={{ fontSize: 15, lineHeight: '19px', color: 'var(--cth-ink-900)' }}>
                  <MarkdownPreview source={open.q} variant="card" roots={roots(open.q)} onOpenFile={openFile} />
                </div>
              )}
              {description && (
                <div dir={rtl ? 'auto' : undefined} style={{
                  fontSize: 15, lineHeight: '19px', color: 'var(--cth-ink-900)',
                  ...(open ? { paddingTop: 8, boxShadow: 'inset 0 1px 0 var(--cth-ink-100)' } : {})
                }}>
                  <MarkdownPreview source={description} variant="card" roots={roots(description)} onOpenFile={openFile} />
                </div>
              )}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <PixelButton variant="primary" size="sm" disabled={busy === t.id} onClick={() => void bringBack(t)}>
                  {translate('backlog.bringBack')}
                </PixelButton>
                <PixelButton size="sm" disabled={busy === t.id} onClick={() => openEdit(t)}>
                  {translate('backlog.edit')}
                </PixelButton>
                {shelvedMs(t) > 0 && (
                  <span style={{ fontSize: 12, color: 'var(--cth-ink-700)' }}>
                    {translate('backlog.shelvedOn', { date: new Date(shelvedMs(t)).toLocaleDateString() })}
                  </span>
                )}
              </div>
              </>)}
              <StuckList stuck={dependentsTree(t.id, tasks)} nameFor={nameFor} />
            </div>
          </div>
        );
      })}
    </div>
  );
}
