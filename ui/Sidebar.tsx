import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Button, Dialog, Icon, MenuItem, Popover, SettingsIcon, ShellIcon, TextField, useActiveMode, useAppUi, useModeAutomationDescribe, useNavigation, useSteppedRail } from '@geode/ui';
import type { ProjectRecord, ThreadRecord } from '../shared/types';
import { BranchIcon, MoreIcon, UndoIcon } from './icons';
import { AddProjectDialog, ProjectSettingsDialog } from './ProjectDialogs';
import { readSidebarCollapse, summarizeProjectThreads, writeSidebarCollapse } from './state';
import { deleteThread, newThread, removeProject, renameThread, selectThread, setSettled, startDescribedAutomationThread, useCodeStore } from './store';

const PROJECT_LIMIT = 5;
const RECENT_LIMIT = 8;

type SidebarNode =
  | { kind: 'project'; key: string; project: ProjectRecord; threads: ThreadRecord[]; open: boolean }
  | { kind: 'thread'; key: string; thread: ThreadRecord; parent?: string }
  | { kind: 'more'; key: string; groupKey: string; label: string; unread: boolean; parent?: string };

type VisibleNode = { node: SidebarNode; depth: number; visible: boolean; parent?: string };

let sharedTitleObserver: ResizeObserver | undefined;
const measureTitleOverflow = (el: HTMLElement) => { el.dataset.overflow = String(el.scrollWidth > el.clientWidth); };
const titleObserver = () => (sharedTitleObserver ??= new ResizeObserver(entries => {
  for (const e of entries) measureTitleOverflow(e.target as HTMLElement);
}));

function SidebarTitle({ text, className, visible }: { text: string; className?: string; visible: boolean }) {
  const label = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = label.current;
    if (!el || !visible) return;
    measureTitleOverflow(el);
    const observer = titleObserver();
    observer.observe(el);
    return () => observer.unobserve(el);
  }, [text, visible]);
  return <span ref={label} className={className}>{text}</span>;
}

const UnreadDot = ({ label }: { label: string }) => <span className="sidebar-unread-dot" role="img" aria-label={label} title={label} />;

const ShowMoreRow = ({ depth, visible, unread, label, onExpand }: { depth: number; visible: boolean; unread: boolean; label: string; onExpand(): void }) => (
  <div className="sidebar-tree-node" style={{ '--node-depth': depth } as CSSProperties} data-visible={visible} inert={!visible} aria-hidden={!visible || undefined}>
    <div className="sidebar-node-clip">
      <button type="button" className="sidebar-tree-content sidebar-show-more" onClick={onExpand}>
        {unread && <UnreadDot label={`Unread response hidden in ${label}`} />}
        <span>Show more</span>
      </button>
    </div>
  </div>
);

function TreeRail({ nodes, selectedThreadId, draftProjectId }: { nodes: VisibleNode[]; selectedThreadId: string | null; draftProjectId: string | null }) {
  const layout = useMemo(() => nodes.map(r => `${r.node.key}:${r.visible ? 1 : 0}:${r.depth}:${r.parent ?? ''}`).join('|'), [nodes]);
  const { trackRef, activeRef } = useSteppedRail({
    rowSelector: '.sidebar-tree-node', layoutKey: layout, mode: 'tree', transitionSettleMs: 220,
    measure: elements => elements.map((element, index) => {
      const row = nodes[index]!;
      const styles = getComputedStyle(element.querySelector<HTMLElement>('.sidebar-tree-content') ?? element);
      const padTop = parseFloat(styles.paddingTop) || 0, padBottom = parseFloat(styles.paddingBottom) || 0;
      return {
        element, key: row.node.key, depth: row.depth, parent: row.parent,
        size: element.getBoundingClientRect().height, full: (parseFloat(styles.lineHeight) || 20) + padTop + padBottom,
        padTop, padBottom, breakSegment: row.node.kind === 'more', hidden: !row.visible,
      };
    }),
    highlight: result => {
      const selected = nodes.find(({ node }) => node.kind === 'thread'
        ? node.thread.id === selectedThreadId : node.kind === 'project' && node.project.id === draftProjectId);
      let end = selected;
      while (end && !end.visible) end = nodes.find(({ node }) => node.key === end?.parent);
      const startKey = end?.node.kind === 'project' ? end.node.key : end?.parent ?? nodes.find(row => row.visible)?.node.key;
      return { top: startKey ? result.bounds.get(startKey)?.top : 0, bottom: end ? result.bounds.get(end.node.key)?.bottom : 0, visible: !!end, dataset: { start: startKey ?? '', end: end?.node.key ?? '' } };
    },
    highlightDeps: [selectedThreadId, draftProjectId],
  });
  return <>
    <svg ref={trackRef} className="sidebar-tree-rail sidebar-rail-track" aria-hidden="true"><path /></svg>
    <svg ref={activeRef} className="sidebar-tree-rail sidebar-rail-active" aria-hidden="true"><path /></svg>
  </>;
}

const ThreadTreeRow = memo(function ThreadTreeRow({ thread, depth, visible, selected, onOpen }: {
  thread: ThreadRecord; depth: number; visible: boolean; selected: boolean; onOpen(id: string): void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(thread.title);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const hint = thread.worktreeBranch || (thread.worktreePath ? 'worktree' : null);
  const settled = Boolean(thread.settledAt);
  const canSettle = settled || (thread.status !== 'running' && !thread.needsYou);
  const states = [thread.needsYou && 'needs you', thread.status === 'running' && 'running', thread.unread && !settled && 'unread'].filter(Boolean);
  const commit = () => { setRenaming(false); if (title.trim() && title.trim() !== thread.title) void renameThread(thread.id, title); };
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setRenaming(false); }
  };

  return <div className="sidebar-tree-node sidebar-tree-chat cm-row" style={{ '--node-depth': depth } as CSSProperties}
    data-depth={depth} data-visible={visible} inert={!visible} aria-hidden={!visible || undefined}
    data-selected={selected || undefined} data-menu-open={menuOpen ? 'true' : undefined}
    onContextMenu={e => { e.preventDefault(); setMenuOpen(true); }}>
    <div className="sidebar-node-clip">
      <div className={`sidebar-tree-content sidebar-chat-content${selected ? ' selected' : ''}`}>
        {renaming
          ? <TextField className="cm-rename" aria-label="Thread title" autoFocus value={title} onChange={e => setTitle(e.target.value)} onKeyDown={keys} onBlur={commit} />
          : <button type="button" className={`sidebar-node-main${selected ? ' selected' : ''}`} aria-current={selected ? 'page' : undefined}
            aria-label={states.length ? `${thread.title}, ${states.join(', ')}` : thread.title} title={thread.title} onClick={() => onOpen(thread.id)}>
            <SidebarTitle className="sidebar-chat-title" text={thread.title} visible={visible} />
            {hint && <span className="cm-row-hint" title={thread.worktreePath ?? undefined}><BranchIcon />{hint}</span>}
            {thread.needsYou && <span className="sidebar-needs-you" title="Waiting for you in this thread">Needs you</span>}
            {thread.unread && !settled && thread.status !== 'running' && <UnreadDot label="Unread response" />}
            {thread.status === 'running' && <span className="sidebar-activity" role="img" aria-label="Thread is running" title="Running" />}
          </button>}
        {!renaming && <div className="sidebar-project-actions">
          {canSettle && <button type="button" className="sidebar-project-action" data-testid={settled ? 'thread-unsettle' : 'thread-settle'}
            aria-label={`${settled ? 'Unsettle' : 'Settle'} ${thread.title}`} title={settled ? 'Move back to active' : 'Settle thread'}
            onClick={() => void setSettled(thread.id, !settled)}>{settled ? <UndoIcon /> : <Icon name="check" />}</button>}
          <Popover label={`${thread.title} actions`} role="menu" align="end" open={menuOpen} onOpenChange={setMenuOpen}
            trigger={props => <button {...props} type="button" className="sidebar-project-action" aria-label={`More actions for ${thread.title}`} title="Thread actions"><MoreIcon /></button>}>
            {close => <>
              <MenuItem onClick={() => { close(); setTitle(thread.title); setRenaming(true); }}>Rename</MenuItem>
              <MenuItem tone="danger" onClick={() => { close(); setConfirmDelete(true); }}>Delete</MenuItem>
            </>}
          </Popover>
        </div>}
      </div>
    </div>
    {confirmDelete && <Dialog open onClose={() => setConfirmDelete(false)} title={`Delete “${thread.title}”?`}
      description="Its timeline and staged attachments are removed. Project files are not touched."
      actions={<><Button variant="ghost" onClick={() => setConfirmDelete(false)}>Cancel</Button><Button variant="danger" onClick={() => { setConfirmDelete(false); void deleteThread(thread.id); }}>Delete thread</Button></>} />}
  </div>;
});

const ProjectTreeRow = memo(function ProjectTreeRow({ project, threads, open, visible, draftHere, onToggle, onStart, onSettings }: {
  project: ProjectRecord; threads: ThreadRecord[]; open: boolean; visible: boolean; draftHere: boolean;
  onToggle(): void; onStart(projectId: string): void; onSettings(project: ProjectRecord): void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const summary = !open && threads.length > 0 ? summarizeProjectThreads(threads) : null;
  const hasUnread = threads.some(t => t.unread && !t.settledAt && t.status !== 'running');
  const collapsedStates = summary ? [summary.needsYou && 'needs you', summary.running && 'running', summary.unread && 'unread'].filter(Boolean) : [];

  return <div className="sidebar-tree-node sidebar-tree-folder cm-project" style={{ '--node-depth': 0 } as CSSProperties}
    data-depth={0} data-visible={visible} inert={!visible} aria-hidden={!visible || undefined}
    data-active={draftHere ? 'true' : undefined} data-menu-open={menuOpen ? 'true' : undefined}>
    <div className="sidebar-node-clip">
      <div className={`sidebar-tree-content sidebar-folder-content${draftHere ? ' selected' : ''}`}>
        <button type="button" className="sidebar-node-main cm-project-toggle" aria-expanded={open}
          aria-label={collapsedStates.length ? `${project.name}, ${collapsedStates.join(', ')}` : undefined}
          aria-current={draftHere ? 'page' : undefined} onClick={onToggle} title={project.path}>
          <SettingsIcon name="folder" />
          <SidebarTitle className="sidebar-chat-title" text={project.name} visible={visible} />
          {!open && summary?.needsYou && <span className="sidebar-needs-you">Needs you</span>}
          {!open && summary?.running && <span className="sidebar-activity" role="img" aria-label="Running" title="Running" />}
          {(open ? hasUnread : summary?.unread && !summary.running) && <UnreadDot label={`Unread response in ${project.name}`} />}
        </button>
        <div className="sidebar-project-actions">
          <Popover label={`${project.name} actions`} role="menu" align="end" open={menuOpen} onOpenChange={setMenuOpen}
            trigger={props => <button {...props} type="button" className="sidebar-project-action" aria-label={`More actions for ${project.name}`} title={`Manage ${project.name}`}><MoreIcon /></button>}>
            {close => <>
              <MenuItem onClick={() => { close(); onStart(project.id); }}>New thread</MenuItem>
              <MenuItem onClick={() => { close(); onSettings(project); }}>Project settings…</MenuItem>
              <MenuItem tone="danger" onClick={() => { close(); setConfirmRemove(true); }}>Remove from Projects</MenuItem>
            </>}
          </Popover>
          <button type="button" className="sidebar-project-action" aria-label={`New thread in ${project.name}`} title={`New thread in ${project.name}`} onClick={() => onStart(project.id)}>
            <ShellIcon name="newChat" />
          </button>
        </div>
      </div>
    </div>
    {confirmRemove && <Dialog open onClose={() => setConfirmRemove(false)} title={`Remove “${project.name}”?`}
      description="The project leaves the Code sidebar. Its folder, files and threads stay; its threads move to Recents."
      actions={<><Button variant="ghost" onClick={() => setConfirmRemove(false)}>Cancel</Button><Button variant="danger" onClick={() => { setConfirmRemove(false); void removeProject(project.id); }}>Remove project</Button></>} />}
  </div>;
});

function SidebarSection({ id, label, open, onToggle, emptyLabel, action, count, unread, className, rows, selectedThreadId, draftProjectId, renderRow }: {
  id: string; label: string; open: boolean; onToggle(): void; emptyLabel: string; action?: ReactNode;
  count?: number; unread?: boolean; className?: string; rows: VisibleNode[];
  selectedThreadId: string | null; draftProjectId: string | null; renderRow(row: VisibleNode): ReactNode;
}) {
  return <section className={`workspace-section${className ? ` ${className}` : ''}`} data-state={open ? 'open' : undefined} aria-label={label}>
    <div className="workspace-section-head">
      <button type="button" className="workspace-section-toggle cm-section-toggle" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <span>{label}</span>
        {unread && <UnreadDot label={`Unread response in ${label}`} />}
        <svg className={`sidebar-chevron${open ? ' expanded' : ''}`} viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4" /></svg>
      </button>
      {count !== undefined && count > 0 && <span className="workspace-section-count cm-section-count" aria-hidden="true">{count}</span>}
      {action}
    </div>
    {rows.length > 0 ? (
      <div className="sidebar-tree" id={id}>
        <TreeRail nodes={rows} selectedThreadId={selectedThreadId} draftProjectId={draftProjectId} />
        {rows.map(renderRow)}
      </div>
    ) : (
      <div className="workspace-empty-collapse" data-visible={open} inert={!open} aria-hidden={!open || undefined}>
        <div className="sidebar-node-clip"><p className="workspace-empty" id={id}>{emptyLabel}</p></div>
      </div>
    )}
  </section>;
}

function FlatThreadSection({ id, label, threads, open, onToggle, emptyLabel, action, count, className, selectedId, onOpen }: {
  id: string; label: string; threads: ThreadRecord[]; open: boolean; onToggle(): void;
  emptyLabel: string; action?: ReactNode; count?: number; className?: string; selectedId: string | null; onOpen(id: string): void;
}) {
  const [expandedAll, setExpandedAll] = useState(false);
  const selectedIndex = threads.findIndex(t => t.id === selectedId);
  const limit = expandedAll || selectedIndex >= RECENT_LIMIT ? Infinity : RECENT_LIMIT;
  const rows = useMemo<VisibleNode[]>(() => {
    const out: VisibleNode[] = threads.map((thread, index) => ({ node: { kind: 'thread', key: `thread:${thread.id}`, thread }, depth: 0, visible: open && index < limit }));
    if (threads.length > RECENT_LIMIT && !expandedAll && selectedIndex < RECENT_LIMIT) {
      out.push({ node: { kind: 'more', key: `more:${id}`, groupKey: id, label, unread: threads.slice(RECENT_LIMIT).some(t => t.unread && !t.settledAt) }, depth: 0, visible: open });
    }
    return out;
  }, [threads, open, limit, expandedAll, selectedIndex, id, label]);
  const hasUnread = threads.some(t => t.unread && !t.settledAt && t.status !== 'running');

  return <SidebarSection id={id} label={label} open={open} unread={hasUnread} count={count} className={className} emptyLabel={emptyLabel} action={action}
    rows={rows} selectedThreadId={selectedId} draftProjectId={null} onToggle={() => { setExpandedAll(false); onToggle(); }}
    renderRow={({ node, depth, visible }) => node.kind === 'thread'
      ? <ThreadTreeRow key={node.key} thread={node.thread} depth={depth} visible={visible} selected={node.thread.id === selectedId} onOpen={onOpen} />
      : node.kind === 'more' ? <ShowMoreRow key={node.key} depth={depth} visible={visible} unread={node.unread} label={label} onExpand={() => setExpandedAll(true)} /> : null} />;
}

export default function CodeSidebar() {
  const { data, selectedThreadId, draft } = useCodeStore();
  const appUi = useAppUi();
  const navigation = useNavigation();
  const { setActiveMode } = useActiveMode();
  const [open, setOpen] = useState(() => ({
    projects: readSidebarCollapse('projects', true),
    recents: readSidebarCollapse('recents', true),
    settled: readSidebarCollapse('settled', false),
  }));
  const [projectOpen, setProjectOpen] = useState<Record<string, boolean>>({});
  const projectOpenCache = useRef<Record<string, boolean>>({});
  const [showAllByProject, setShowAllByProject] = useState<Record<string, boolean>>({});
  const [adding, setAdding] = useState(false);
  const [settingsFor, setSettingsFor] = useState<ProjectRecord | null>(null);
  const showSelection = navigation.page === 'code.code';
  const activeSelectedId = showSelection ? selectedThreadId : null;
  const draftProjectId = showSelection && !selectedThreadId ? (draft?.projectId ?? null) : null;

  const openThread = useCallback((id: string) => { selectThread(id); if (navigation.page !== 'code.code') setActiveMode('code.code'); appUi.setSidebarOpen(false); }, [appUi, navigation.page, setActiveMode]);
  const startThread = useCallback((projectId: string | null) => { newThread(projectId); if (navigation.page !== 'code.code') setActiveMode('code.code'); appUi.setSidebarOpen(false); }, [appUi, navigation.page, setActiveMode]);
  useModeAutomationDescribe('code', useCallback(async (text: string) => { await startDescribedAutomationThread(text); }, []));

  const toggle = (key: keyof typeof open) => setOpen(c => { const next = !c[key]; writeSidebarCollapse(key, next); return { ...c, [key]: next }; });
  const isProjectOpen = (projectId: string) => projectId in projectOpen ? projectOpen[projectId]! : (projectOpenCache.current[projectId] ??= readSidebarCollapse(`project:${projectId}`, true));
  const toggleProject = useCallback((projectId: string) => {
    const next = !(projectId in projectOpen ? projectOpen[projectId]! : (projectOpenCache.current[projectId] ?? readSidebarCollapse(`project:${projectId}`, true)));
    projectOpenCache.current[projectId] = next;
    writeSidebarCollapse(`project:${projectId}`, next);
    setProjectOpen(c => ({ ...c, [projectId]: next }));
    setShowAllByProject(c => ({ ...c, [projectId]: false }));
  }, [projectOpen]);

  const { byProject, recents, settled, projectsHaveUnread } = useMemo(() => {
    const projectIds = new Set(data.projects.map(p => p.id));
    const map = new Map<string, ThreadRecord[]>(), rec: ThreadRecord[] = [], set: ThreadRecord[] = [];
    let unread = false;
    for (const t of data.threads) {
      if (t.parentThreadId || t.automationHidden) continue;
      if (t.settledAt) { set.push(t); continue; }
      if (t.projectId && projectIds.has(t.projectId)) {
        let list = map.get(t.projectId);
        if (!list) { list = []; map.set(t.projectId, list); }
        list.push(t);
        if (t.unread && t.status !== 'running') unread = true;
      } else rec.push(t);
    }
    set.sort((a, b) => (b.settledAt ?? 0) - (a.settledAt ?? 0));
    return { byProject: map, recents: rec, settled: set, projectsHaveUnread: unread };
  }, [data.threads, data.projects]);

  const projectRows = useMemo<VisibleNode[]>(() => {
    const out: VisibleNode[] = [];
    for (const project of data.projects) {
      const pThreads = byProject.get(project.id) ?? [], pOpen = isProjectOpen(project.id), pKey = `project:${project.id}`;
      out.push({ node: { kind: 'project', key: pKey, project, threads: pThreads, open: pOpen }, depth: 0, visible: open.projects });
      const showAll = Boolean(showAllByProject[project.id]) || pThreads.findIndex(t => t.id === activeSelectedId) >= PROJECT_LIMIT;
      const limit = showAll ? Infinity : PROJECT_LIMIT;
      for (let i = 0; i < pThreads.length; i++) {
        out.push({ node: { kind: 'thread', key: `thread:${pThreads[i]!.id}`, thread: pThreads[i]!, parent: pKey }, depth: 1, parent: pKey, visible: open.projects && pOpen && i < limit });
      }
      if (pThreads.length > PROJECT_LIMIT && !showAll) {
        out.push({ node: { kind: 'more', key: `more:${pKey}`, groupKey: project.id, label: project.name, unread: pThreads.slice(PROJECT_LIMIT).some(t => t.unread && !t.settledAt), parent: pKey }, depth: 1, parent: pKey, visible: open.projects && pOpen });
      }
    }
    return out;
  }, [data.projects, byProject, open.projects, projectOpen, activeSelectedId, showAllByProject]);

  return <nav className="cm-sidebar geode-chat-list" aria-label="Code">
    <div className="workspace-sections">
      <SidebarSection id="cm-projects" label="Projects" open={open.projects} unread={projectsHaveUnread} emptyLabel="No projects yet"
        rows={projectRows} selectedThreadId={activeSelectedId} draftProjectId={draftProjectId} onToggle={() => toggle('projects')}
        action={<button type="button" className="workspace-section-action" aria-label="Add project" title="Add project" onClick={() => setAdding(true)}><Icon name="plus" /></button>}
        renderRow={({ node, depth, visible }) => node.kind === 'project'
          ? <ProjectTreeRow key={node.key} project={node.project} threads={node.threads} open={node.open} visible={visible} draftHere={draftProjectId === node.project.id}
            onToggle={() => toggleProject(node.project.id)} onStart={startThread} onSettings={setSettingsFor} />
          : node.kind === 'thread'
            ? <ThreadTreeRow key={node.key} thread={node.thread} depth={depth} visible={visible} selected={node.thread.id === activeSelectedId} onOpen={openThread} />
            : <ShowMoreRow key={node.key} depth={depth} visible={visible} unread={node.unread} label={node.label} onExpand={() => setShowAllByProject(c => ({ ...c, [node.groupKey]: true }))} />} />
      <FlatThreadSection id="cm-recents" label="Recents" threads={recents} open={open.recents} onToggle={() => toggle('recents')} emptyLabel="No recent threads yet"
        action={<button type="button" className="workspace-section-action" aria-label="New thread without a project" title="New thread" onClick={() => startThread(null)}><ShellIcon name="newChat" /></button>}
        selectedId={activeSelectedId} onOpen={openThread} />
    </div>
    <div className="workspace-settled-dock">
      <FlatThreadSection id="cm-settled" label="Settled" className="cm-settled" threads={settled} count={settled.length} open={open.settled}
        onToggle={() => toggle('settled')} emptyLabel="No settled threads" selectedId={activeSelectedId} onOpen={openThread} />
    </div>
    <AddProjectDialog open={adding} onClose={() => setAdding(false)} />
    <ProjectSettingsDialog project={settingsFor} onClose={() => setSettingsFor(null)} />
  </nav>;
}
