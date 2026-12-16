import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Button, EdgeToggle, Icon, IconButton, Notice, Spinner, TextField, useAppUi, useShardSettings, useShellShortcuts, WorkspacePanel, type PreviewTarget } from '@geode/ui';
import type { DelegationRecord, ProjectRecord, ThreadRecord, TimelineEventRecord } from '../shared/types';
import GitStrip from './BranchPopover';
import Composer from './Composer';
import DelegationCard from './DelegationCard';
import { repoRelativePath, sameRepoPath } from './diff';
import GitTab, { type GitSectionTab, type GitSummary, type GitTargetRef } from './GitTab';
import { BranchIcon } from './icons';
import PendingCards from './PendingCards';
import { AddProjectDialog } from './ProjectDialogs';
import { readWorkspacePref, readWorkspaceWidth, writeWorkspacePref, writeWorkspaceWidth } from './state';
import SubagentTab from './SubagentTab';
import { call, clearError, ensureDetail, markRead, newThread, renameThread, useCodeStore } from './store';
import Timeline, { type TimelineProps } from './Timeline';
import UsageStrip from './UsagePopover';

function ThreadTitle({ thread }: { thread: ThreadRecord }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(thread.title);
  const commit = () => { setEditing(false); if (value.trim() && value.trim() !== thread.title) void renameThread(thread.id, value); };
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(false); }
  };
  if (editing) return <TextField className="cm-title-input" aria-label="Thread title" autoFocus value={value} onChange={e => setValue(e.target.value)} onBlur={commit} onKeyDown={keys} />;
  return <h1 className="cm-title"><button type="button" title="Rename thread" onClick={() => { setValue(thread.title); setEditing(true); }}>{thread.title}</button></h1>;
}

const gitTargetFor = (thread: ThreadRecord | null, project: ProjectRecord | null): GitTargetRef | null =>
  thread ? { kind: 'thread', thread } : project ? { kind: 'project', project } : null;

const gitVersionFor = (gitVersions: Record<string, number>, thread: ThreadRecord | null, project: ProjectRecord | null) =>
  thread ? (gitVersions[thread.id] ?? 0) + (thread.projectId ? (gitVersions[`project:${thread.projectId}`] ?? 0) : 0)
    : project ? (gitVersions[`project:${project.id}`] ?? 0) : 0;

export interface CodeSurfaceViewProps extends Pick<TimelineProps, 'onOpenFile' | 'onOpenPreview' | 'renderDelegation'> {
  active: boolean;
  workspaceOpen?: boolean;
  edgeToggle?: ReactNode;
  drawer?(context: { thread: ThreadRecord | null; project: ProjectRecord | null; gitTarget: GitTargetRef | null; gitVersion: number }): ReactNode;
  onOpenGit?(section?: GitSectionTab): void;
}

function NavToggle() {
  const { setSidebarOpen } = useAppUi();
  return <span className="cm-nav-toggle"><IconButton label="Open navigation" icon={<Icon name="sidebar" />} onClick={() => setSidebarOpen(true)} /></span>;
}

const LoadingState = ({ error }: { error: string }) => (
  <div className="cm-center">{error ? <Notice tone="error" title="Code Mode is unavailable">{error}</Notice> : <Spinner label="Loading Code Mode" />}</div>
);

export function CodeSurfaceView(props: CodeSurfaceViewProps) {
  const { active } = props;
  const { data, selectedThreadId, draft, error, connection, gitVersions, usageVersion } = useCodeStore(active);
  const { sidebarCollapsed } = useAppUi();
  const openSettings = useShardSettings();
  const navGap = sidebarCollapsed || undefined;
  const [addingProject, setAddingProject] = useState(false);
  const thread = data.threads.find(e => e.id === selectedThreadId) ?? null;
  const detail = thread ? data.details[thread.id] : undefined;

  useEffect(() => { if (data.ready && !selectedThreadId && !draft) newThread(null); }, [data.ready, selectedThreadId, draft]);
  useEffect(() => { if (thread) void ensureDetail(thread.id); }, [thread?.id]);
  useEffect(() => { if (active && thread?.unread && !thread.settledAt) void markRead(thread.id); }, [active, thread?.id, thread?.unread]);

  const project = data.projects.find(e => e.id === (thread?.projectId ?? draft?.projectId)) ?? null;
  const gitTarget = useMemo(() => gitTargetFor(thread, project), [thread, project]);
  const gitVersion = gitVersionFor(gitVersions, thread, project);
  const banner = error && data.ready ? <Notice tone="error" actions={<Button variant="ghost" onClick={clearError}>Dismiss</Button>}>{error}</Notice> : null;
  const offline = data.ready && connection === 'reconnecting' ? <p className="cm-offline" role="status">Reconnecting to Code Mode…</p> : null;

  if (!thread && !draft) {
    return <div className="cm-surface" data-active={active || undefined} data-nav-gap={navGap}>
      <header className="cm-header cm-header-bare" data-window-drag><NavToggle /></header>
      {banner}{offline}<LoadingState error={error} /></div>;
  }

  const isEmpty = !thread || (detail !== undefined && detail.turns.length === 0);
  const hasUsableCli = data.harnesses.some(e => e.usable && (data.settings?.harnesses[e.id]?.enabled ?? true));
  const needsCli = data.ready && data.harnesses.length > 0 && !hasUsableCli;
  const needsProject = data.ready && data.projects.length === 0;

  return <div className="cm-surface" data-active={active || undefined} data-nav-gap={navGap} data-ws-open={props.workspaceOpen || undefined}>
    <div className="cm-body">
      <div className="cm-column">
        <header className="cm-header" data-window-drag>
          <NavToggle />
          <div className="cm-header-main">
            <div className="cm-header-breadcrumb">
              {project && <><span className="cm-header-project" title={project.path}>{project.name}</span><span className="cm-header-sep" aria-hidden="true">/</span></>}
              {thread ? <ThreadTitle thread={thread} /> : <h1 className="cm-title"><span>New thread</span></h1>}
            </div>
          </div>
          <div className="cm-header-actions">
            {gitTarget && <GitStrip target={gitTarget} version={gitVersion} onOpenGit={section => props.onOpenGit?.(section)} />}
            <UsageStrip harnesses={data.harnesses} settings={data.settings} usageVersion={usageVersion} />
          </div>
        </header>
        {banner}{offline}
        <div className="cm-main" data-empty={isEmpty ? 'true' : undefined}>
          {isEmpty ? (
            <div className="cm-empty-hero">
              <h2>{project ? `What shall we build in ${project.name}?` : 'What shall we build?'}</h2>
              {project && <p>{project.path}</p>}
              {(needsCli || needsProject) && <div className="cm-empty-actions">
                {needsCli && <Button variant="primary" onClick={openSettings}>Set up a coding CLI</Button>}
                {needsProject && <Button variant={needsCli ? 'secondary' : 'primary'} onClick={() => setAddingProject(true)}>Add a project folder</Button>}
              </div>}
            </div>
          ) : detail ? (
            <Timeline thread={thread!} detail={detail} onOpenFile={props.onOpenFile} onOpenPreview={props.onOpenPreview} renderDelegation={props.renderDelegation} />
          ) : (
            <div className="cm-center"><Spinner label="Loading thread" /></div>
          )}
          <div className="cm-dock">
            {detail && <PendingCards requests={detail.pendingRequests} />}
            <Composer key={thread?.id ?? `draft:${draft?.projectId ?? ''}`} thread={thread} draft={thread ? null : draft} queue={detail?.queue ?? []} />
          </div>
        </div>
      </div>
      {props.drawer?.({ thread, project, gitTarget, gitVersion })}
    </div>
    {props.edgeToggle}
    <AddProjectDialog open={addingProject} onClose={() => setAddingProject(false)} />
  </div>;
}

const NARROW = '(max-width: 1000px)', MIN_WIDTH = 320, DEFAULT_WIDTH = 520;

function useNarrow() {
  const [narrow, setNarrow] = useState(() => matchMedia(NARROW).matches);
  useEffect(() => {
    const query = matchMedia(NARROW);
    const change = () => setNarrow(query.matches);
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);
  return narrow;
}

function Resizer({ width, onWidth, onResizing }: { width: number; onWidth(width: number): void; onResizing(active: boolean): void }) {
  const drag = useRef<{ x: number; width: number } | null>(null);
  const clamp = (value: number) => Math.round(Math.max(MIN_WIDTH, Math.min(value, window.innerWidth - 420)));
  return <div className="cm-ws-resizer" role="separator" aria-orientation="vertical" aria-label="Workspace width" aria-valuemin={MIN_WIDTH} aria-valuenow={width} tabIndex={0}
    title="Drag to resize. Double-click to reset."
    onPointerDown={e => { if (!e.button) { e.preventDefault(); drag.current = { x: e.clientX, width }; onResizing(true); e.currentTarget.setPointerCapture(e.pointerId); } }}
    onPointerMove={e => { if (drag.current) onWidth(clamp(drag.current.width - (e.clientX - drag.current.x))); }}
    onLostPointerCapture={() => { drag.current = null; onResizing(false); }}
    onDoubleClick={() => onWidth(clamp(DEFAULT_WIDTH))}
    onKeyDown={e => {
      const step = e.shiftKey ? 50 : 10, next = e.key === 'ArrowLeft' ? width + step : e.key === 'ArrowRight' ? width - step : undefined;
      if (next !== undefined) { e.preventDefault(); onWidth(clamp(next)); }
    }} />;
}

const htmlTarget = (event: TimelineEventRecord): PreviewTarget | null => {
  const { artifactId, title, url } = event.payload as { artifactId?: string; title?: string; url?: string };
  return artifactId && url ? { id: artifactId, title: title ?? 'Visual', kind: 'file', html: true, url } : null;
};

/** Code Mode's surface mirroring Chat Mode's full-height WorkspacePanel & EdgeToggle. */
export default function CodeSurface({ active = true }: { active?: boolean }) {
  const { data, selectedThreadId } = useCodeStore(false);
  const thread = data.threads.find(e => e.id === selectedThreadId) ?? null;
  const events = thread ? data.details[thread.id]?.events : undefined;
  const narrow = useNarrow();
  const [open, setOpenState] = useState(() => readWorkspacePref('open', false));
  const [tab, setTab] = useState('');
  const [width, setWidthState] = useState(() => readWorkspaceWidth(DEFAULT_WIDTH, MIN_WIDTH, 1200));
  const setOpen = useCallback((next: boolean) => { setOpenState(next); writeWorkspacePref('open', next); }, []);
  const setWidth = useCallback((next: number) => { setWidthState(next); writeWorkspaceWidth(next); }, []);
  const [resizing, setResizing] = useState(false);
  const [preview, setPreview] = useState<PreviewTarget>();
  const [subagent, setSubagent] = useState<string | null>(null);
  const [gitFocus, setGitFocus] = useState<{ path: string; key: number }>();
  const [gitSectionRequest, setGitSectionRequest] = useState<{ section: GitSectionTab; key: number }>();
  const focusKey = useRef(0);
  useEffect(() => { setPreview(undefined); setSubagent(null); setGitFocus(undefined); setGitSectionRequest(undefined); setTab(''); }, [thread?.id]);
  useShellShortcuts({ '.': () => { if (active) setOpen(!open); } });

  const show = useCallback((next: string) => { setOpen(true); setTab(next); }, [setOpen]);
  const openGit = useCallback((section?: GitSectionTab) => {
    if (section) setGitSectionRequest({ section, key: ++focusKey.current });
    show('git');
  }, [show]);
  const targets = useMemo(() => (events ?? []).filter(e => e.kind === 'html_render').map(htmlTarget).filter((t): t is PreviewTarget => !!t), [events]);
  const openPreview = useCallback((event: TimelineEventRecord) => { const target = htmlTarget(event); if (target) { setPreview(target); show('preview'); } }, [show]);
  const openFile = useCallback(async (path: string) => {
    if (!thread) return;
    const status = await call<GitSummary>(`/threads/${encodeURIComponent(thread.id)}/git/status`).then(s => s.status, () => undefined);
    const relative = status && repoRelativePath(path, status.root, thread.cwd);
    const match = status && relative && status.files.find(f => sameRepoPath(f.path, relative, status.root));
    if (match) { setGitFocus({ path: match.path, key: ++focusKey.current }); show('git'); } else show('files');
  }, [thread, show]);
  const handleOpenFile = useCallback((path: string) => { void openFile(path); }, [openFile]);
  const renderDelegation = useCallback((event: TimelineEventRecord, delegation: DelegationRecord | undefined) => (
    <DelegationCard parentThreadId={event.threadId} event={event} delegation={delegation} onOpen={id => { setSubagent(id); setOpen(true); }} />
  ), [setOpen]);
  const child = subagent ? data.threads.find(e => e.id === subagent) : undefined;

  const drawer = ({ thread: current, project, gitTarget, gitVersion }: { thread: ThreadRecord | null; project: ProjectRecord | null; gitTarget: GitTargetRef | null; gitVersion: number }) => {
    const folder = current?.cwd ?? project?.path ?? '';
    const ownerKey = current?.id ?? (project ? `draft:${project.id}` : 'draft:none');
    const panel = (mode: 'inline' | 'overlay') => <WorkspacePanel
      ownerKey={ownerKey} folder={folder} mode={mode} open={open} active={active} onClose={() => setOpen(false)}
      tab={tab} onTabChange={setTab} nativeTabs={['preview', 'files', 'terminal']}
      extraTabs={[{
        id: 'git', title: 'Git', order: -1, icon: <BranchIcon />, shortcut: 'G',
        content: <GitTab key={ownerKey} target={gitTarget} version={gitVersion} active={active && open} focus={gitFocus} sectionRequest={gitSectionRequest} />,
      }]}
      transientTab={subagent ? {
        id: 'subagent', title: `Subagent · ${child?.title ?? 'delegated task'}`,
        content: <SubagentTab threadId={subagent} onOpenFile={handleOpenFile} onOpenPreview={openPreview} />,
        onClose: () => setSubagent(null),
      } : undefined}
      previewHost={{ targets }} previewTarget={preview} onPreviewTarget={setPreview}
    />;
    if (narrow) return panel('overlay');
    return <aside className="cm-workspace" data-open={open || undefined} data-resizing={resizing || undefined} aria-hidden={!open || undefined}
      style={{ '--cm-ws-width': `${width}px` } as CSSProperties}>
      <div className="cm-workspace-inner"><Resizer width={width} onWidth={setWidth} onResizing={setResizing} />{panel('inline')}</div>
    </aside>;
  };

  return <CodeSurfaceView active={active} workspaceOpen={open && !narrow} drawer={drawer} onOpenGit={openGit}
    onOpenFile={handleOpenFile} onOpenPreview={openPreview} renderDelegation={renderDelegation}
    edgeToggle={active ? <EdgeToggle side="right" open={open} label="workspace panel" shortcut="Ctrl+." onToggle={() => setOpen(!open)} /> : null} />;
}
