import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Badge, Button, Checkbox, Icon, IconButton, Notice, Spinner, TextField } from '@geode/ui';
import type { Branch } from '../server/git/service';
import type { Worktree } from '../server/git/worktrees';
import type { ThreadRecord } from '../shared/types';
import { sameRepoPath } from './diff';
import { useFloatingPlacement } from './Dropdown';
import { errorMessage } from './format';
import { gitPath, targetCwd, targetKey, type GitSectionTab, type GitSummary, type GitTargetRef } from './GitTab';
import { BranchIcon, DiffIcon, PullRequestIcon, WorktreeIcon } from './icons';
import { call, jsonBody } from './store';

const threadBase = (thread: ThreadRecord, suffix: string) => `/threads/${encodeURIComponent(thread.id)}/${suffix}`;
const folderName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
const samePath = (a: string, b: string) => sameRepoPath(a.replace(/\\/g, '/').replace(/\/+$/, ''), b.replace(/\\/g, '/').replace(/\/+$/, ''), a);

function BranchPanel({ target, summary, version, onOpenGit, onRefresh, close }: {
  target: GitTargetRef; summary: GitSummary; version: number; onOpenGit(section?: GitSectionTab): void; onRefresh(): void; close(): void;
}) {
  const status = summary.status!;
  const thread = target.kind === 'thread' ? target.thread : null;
  const [data, setData] = useState<{ branches: Branch[]; worktrees: Worktree[] } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [name, setName] = useState('');
  const [branchQuery, setBranchQuery] = useState('');
  const [moving, setMoving] = useState(false);
  const [move, setMove] = useState({ name: '', base: '', carryChanges: true });
  const key = targetKey(target);

  useEffect(() => {
    let live = true;
    call<{ branches: Branch[]; worktrees: Worktree[] }>(gitPath(target, 'branches'))
      .then(value => { if (live) setData(value); }, failure => { if (live) setError(errorMessage(failure)); });
    return () => { live = false; };
  }, [key, version]);

  const run = async (actionKey: string, path: string, body: unknown) => {
    setBusy(actionKey); setError('');
    try { await call(path, jsonBody(body)); setName(''); setMoving(false); onRefresh(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(''); }
  };

  const create = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim()) void run('create', gitPath(target, 'branches/create'), { branch: name.trim() });
  };
  const handoff = (event: FormEvent) => {
    event.preventDefault();
    if (!thread) return;
    void run('move', threadBase(thread, 'worktree-handoff'), {
      ...(move.name.trim() ? { name: move.name.trim() } : {}),
      ...(move.base.trim() ? { base: move.base.trim() } : {}),
      carryChanges: move.carryChanges,
    });
  };

  const others = data?.branches.filter(b => !b.current) ?? [];
  const q = branchQuery.trim().toLowerCase();
  const visibleBranches = q ? others.filter(b => b.name.toLowerCase().includes(q)) : others;
  const trees = data?.worktrees.filter(t => !t.bare && !t.prunable) ?? [];
  const { totals } = status;

  return <div className="cm-branch-panel">
    <div className="cm-branch-head">
      <div className="cm-branch-head-top">
        <strong className="cm-branch-current">
          {summary.isWorktree ? <WorktreeIcon /> : <BranchIcon />}
          <span>{status.branch ?? `Detached at ${status.head?.slice(0, 7) ?? '—'}`}</span>
        </strong>
        {summary.isWorktree && <Badge tone="accent">Worktree</Badge>}
        <IconButton className="cm-branch-close" label="Close git popup" icon={<Icon name="close" />} onClick={close} />
      </div>
      <span className="cm-muted">{status.upstream ? `${status.upstream} · ↑${status.ahead} ↓${status.behind}` : 'Not published'}</span>
    </div>

    <div className="cm-branch-summary">
      <div className="cm-branch-summary-stats">
        <DiffIcon />
        {totals.files > 0
          ? <span>{totals.files} {totals.files === 1 ? 'file' : 'files'} <span className="cm-add">+{totals.additions}</span> <span className="cm-del">−{totals.deletions}</span></span>
          : <span className="cm-muted">Working tree clean</span>}
      </div>
      <div className="cm-branch-summary-links">
        <Button variant="ghost" className="cm-branch-link-btn" onClick={() => { close(); onOpenGit('changes'); }}>Changes</Button>
        <Button variant="ghost" className="cm-branch-link-btn" icon={<PullRequestIcon />} onClick={() => { close(); onOpenGit('prs'); }}>PRs</Button>
      </div>
    </div>

    {error && <Notice tone="error">{error}</Notice>}

    <section aria-label="Switch branch">
      <h3 className="cm-branch-title">Switch branch</h3>
      {!data ? !error && <Spinner size="small" label="Loading branches" />
        : others.length ? <>
          {others.length > 6 && <TextField type="search" className="cm-branch-search" aria-label="Filter branches" placeholder="Filter branches…" value={branchQuery} onChange={e => setBranchQuery(e.target.value)} />}
          {visibleBranches.length ? <ul className="cm-branch-list">{visibleBranches.map(b => <li key={b.name}>
            <button type="button" className="cm-branch-item" disabled={!!busy} onClick={() => void run(`switch:${b.name}`, gitPath(target, 'branches/switch'), { branch: b.name })}>
              <span className="cm-pill-text">{b.name}</span>{busy === `switch:${b.name}` && <Spinner size="small" />}
            </button>
          </li>)}</ul> : <p className="cm-muted">No branches match “{branchQuery.trim()}”.</p>}
        </> : <p className="cm-muted">No other local branches.</p>}
    </section>

    <form className="cm-branch-form" onSubmit={create} aria-label="Create branch">
      <TextField aria-label="New branch name" placeholder="New branch name" value={name} onChange={e => setName(e.target.value)} />
      <Button type="submit" disabled={!name.trim() || !!busy} busy={busy === 'create'}>Create</Button>
    </form>

    {trees.length > 1 && <section aria-label="Worktrees">
      <h3 className="cm-branch-title">Worktrees</h3>
      <ul className="cm-branch-list">{trees.map(tree => {
        const isCurrent = samePath(tree.path, status.root);
        const switchKey = `wt:${tree.path}`;
        const canSwitch = Boolean(thread) && !isCurrent && !busy && thread?.status !== 'running';
        return <li key={tree.path}>
          <button type="button" className="cm-branch-item cm-branch-tree"
            title={isCurrent ? `${tree.path} (active)` : !thread ? tree.path : thread.status === 'running' ? 'Wait for the turn to finish' : `Switch thread to ${tree.path}`}
            data-current={isCurrent || undefined} disabled={!canSwitch}
            onClick={() => thread && void run(switchKey, threadBase(thread, 'worktree-switch'), { path: tree.path })}>
            <WorktreeIcon />
            <span className="cm-pill-text">{tree.branch ?? folderName(tree.path)}</span>
            <span className="cm-muted cm-pill-text">{tree.main ? 'main checkout' : folderName(tree.path)}</span>
            {busy === switchKey ? <Spinner size="small" /> : isCurrent && <Badge tone="neutral">{thread ? 'This thread' : 'Active'}</Badge>}
          </button>
        </li>;
      })}</ul>
    </section>}

    {thread && (!moving ? (
      <Button variant="ghost" icon={<WorktreeIcon />} disabled={!!busy || thread.status === 'running'} onClick={() => setMoving(true)}
        title={thread.status === 'running' ? 'Wait for the turn to finish' : undefined}>Move to worktree…</Button>
    ) : (
      <form className="cm-branch-move" onSubmit={handoff} aria-label="Move to worktree">
        <h3 className="cm-branch-title">Move this thread to a new worktree</h3>
        <TextField autoFocus aria-label="Worktree name" placeholder={`Name (default: ${thread.title})`} value={move.name} onChange={e => setMove({ ...move, name: e.target.value })} />
        <TextField aria-label="Base branch" placeholder={`Base (default: ${summary.baseBranch ?? 'default branch'})`} value={move.base} onChange={e => setMove({ ...move, base: e.target.value })} />
        <Checkbox label="Carry uncommitted changes" checked={move.carryChanges} onChange={carryChanges => setMove({ ...move, carryChanges })} />
        <div className="cm-branch-actions">
          <Button variant="ghost" onClick={() => setMoving(false)}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!!busy} busy={busy === 'move'}>Move</Button>
        </div>
      </form>
    ))}
  </div>;
}

/** Top-bar Git pill whose floating panel stays open on toggle until closed or Escape. */
export default function GitStrip({ target, version, onOpenGit }: { target: GitTargetRef; version: number; onOpenGit(section?: GitSectionTab): void }) {
  const [summary, setSummary] = useState<GitSummary | null>(null);
  const [open, setOpen] = useState(false);
  const [localRefresh, setLocalRefresh] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const key = targetKey(target);

  useEffect(() => {
    let live = true;
    call<GitSummary>(gitPath(target, 'status')).then(value => { if (live) setSummary(value); }, () => { if (live) setSummary(null); });
    return () => { live = false; };
  }, [key, version, localRefresh]);

  const pos = useFloatingPlacement(open, triggerRef, panelRef, { align: 'end', margin: 12, gap: 6, flipAbove: false, deps: summary });
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); setOpen(false); triggerRef.current?.focus(); } };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); };
  }, [open]);

  if (!summary) return null;
  if (!summary.isRepo || !summary.status) {
    return <span className="cm-pill cm-pill-quiet" title={`${targetCwd(target)} is not a git repository`}><BranchIcon /><span>No git</span></span>;
  }

  const { status } = summary;
  const branch = status.branch ?? `detached ${status.head?.slice(0, 7) ?? ''}`.trim();
  const { totals } = status;
  const diffLabel = totals.files > 0 ? `, ${totals.files} changed ${totals.files === 1 ? 'file' : 'files'}, +${totals.additions} -${totals.deletions}` : '';

  return <>
    <button ref={triggerRef} type="button" className="cm-pill cm-git-trigger" data-open={open || undefined} aria-expanded={open} aria-haspopup="dialog"
      aria-label={`Branch ${branch}${summary.isWorktree ? ', worktree' : ''}${status.ahead ? `, ${status.ahead} ahead` : ''}${status.behind ? `, ${status.behind} behind` : ''}${diffLabel}`}
      onClick={() => setOpen(c => !c)}>
      {summary.isWorktree ? <WorktreeIcon /> : <BranchIcon />}
      <span className="cm-pill-text">{branch}</span>
      {(status.ahead > 0 || status.behind > 0) && <span className="cm-git-sync" aria-hidden="true">{status.ahead > 0 && `↑${status.ahead}`}{status.behind > 0 && `↓${status.behind}`}</span>}
      {totals.files > 0 && <span className="cm-git-pill-diff" aria-hidden="true"><span className="cm-add">+{totals.additions}</span><span className="cm-del">−{totals.deletions}</span></span>}
    </button>
    {open && createPortal(
      <div ref={panelRef} role="dialog" aria-label="Branch and git controls" className="ui-popover cm-branch-float" data-placed={pos ? 'true' : undefined} style={pos ?? { top: 0, left: 0 }}>
        <BranchPanel target={target} summary={summary} version={version + localRefresh} onOpenGit={onOpenGit} onRefresh={() => setLocalRefresh(v => v + 1)} close={() => setOpen(false)} />
      </div>,
      document.body,
    )}
  </>;
}
