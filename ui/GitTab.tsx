import { Fragment, memo, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Badge, Button, Checkbox, Disclosure, EmptyState, Icon, IconButton, Markdown, Notice, SegmentedControl, Select, Spinner, Tabs, TextField, type BadgeTone } from '@geode/ui';
import type { PullRequestDetail, PullRequestListResult, PullRequestSummary } from '../server/git/prs';
import type { ChangedFile, CommitDetail, CommitSummary, FileDiff, GitStatus } from '../server/git/service';
import type { Worktree } from '../server/git/worktrees';
import type { ProjectRecord, ThreadRecord } from '../shared/types';
import { parsePatch, sameRepoPath, splitRows, tokenize, type DiffLine } from './diff';
import { errorMessage, formatRelativeTime } from './format';
import { BranchIcon, ChevronIcon, ExternalLinkIcon, GitCommitIcon, PullRequestIcon } from './icons';
import { call, jsonBody } from './store';

export interface GitSummary { isRepo: boolean; cwd: string; status?: GitStatus; baseBranch?: string | null; isWorktree?: boolean; worktrees?: Worktree[] }
export type GitTargetRef = { kind: 'thread'; thread: ThreadRecord } | { kind: 'project'; project: ProjectRecord };
export type GitSectionTab = 'changes' | 'commits' | 'prs';
type DiffMode = 'unified' | 'split';

export const gitPath = (target: GitTargetRef, suffix: string) => target.kind === 'thread'
  ? `/threads/${encodeURIComponent(target.thread.id)}/git/${suffix}`
  : `/projects/${encodeURIComponent(target.project.id)}/git/${suffix}`;
export const targetCwd = (target: GitTargetRef) => target.kind === 'thread' ? target.thread.cwd : target.project.path;
export const targetKey = (target: GitTargetRef) => target.kind === 'thread'
  ? `thread:${target.thread.id}:${target.thread.cwd}`
  : `project:${target.project.id}:${target.project.path}`;

function useJson<T>(path: string | null, refresh: unknown) {
  const [state, setState] = useState<{ path: string | null; data?: T; error?: string }>({ path: null });
  useEffect(() => {
    if (!path) return;
    let live = true;
    call<T>(path).then(data => { if (live) setState({ path, data }); }, error => { if (live) setState({ path, error: errorMessage(error) }); });
    return () => { live = false; };
  }, [path, refresh]);
  return state.path === path && path ? { data: state.data, error: state.error, loading: false } : { data: undefined, error: undefined, loading: !!path };
}

const LETTER: Record<ChangedFile['status'], string> = { modified: 'M', added: 'A', deleted: 'D', untracked: 'U', renamed: 'R', conflicted: 'C', 'type-changed': 'T' };

const Stats = ({ file }: { file: { additions: number; deletions: number; binary?: boolean } }) => file.binary
  ? <span className="cm-git-stats cm-muted">bin</span>
  : <span className="cm-git-stats"><span className="cm-add">+{file.additions}</span><span className="cm-del">−{file.deletions}</span></span>;

const FileRow = memo(function FileRow({ file, selected, onSelect }: { file: ChangedFile; selected: boolean; onSelect(): void }) {
  const slash = file.path.lastIndexOf('/');
  return <li className="cm-git-file" data-selected={selected || undefined}>
    <button type="button" className="cm-git-file-main" aria-current={selected || undefined} title={file.path} onClick={onSelect}>
      <span className="cm-git-badge" data-status={file.status} aria-label={file.status}>{LETTER[file.status]}</span>
      <span className="cm-git-name">{file.path.slice(slash + 1)}</span>
      {slash > 0 && <span className="cm-git-dir">{file.path.slice(0, slash)}</span>}
      <Stats file={file} />
    </button>
  </li>;
});

const Code = memo(function Code({ text, path }: { text: string; path: string }) {
  return <>{tokenize(text, path).map((t, i) => t.kind === 'plain' ? <Fragment key={i}>{t.text}</Fragment> : <span key={i} data-token={t.kind}>{t.text}</span>)}</>;
});

const num = (line: DiffLine | null, side: 'old' | 'new') => (line ? (side === 'old' ? line.oldLine : line.newLine) ?? '' : '');
const eofMarker = (line: DiffLine) => (line.noNewline ? <span className="cm-dv-eof" title="No newline at end of file">⏎̸</span> : null);

/** Unified or side-by-side view of one file's patch. */
export const DiffView = memo(function DiffView({ diff, file, mode, onModeChange, loading, error, empty }: {
  diff?: FileDiff; file?: ChangedFile | null; mode: DiffMode; onModeChange(mode: DiffMode): void; loading?: boolean; error?: string; empty: string;
}) {
  const parsed = useMemo(() => (diff ? parsePatch(diff.patch) : null), [diff]);
  const rows = useMemo(() => (mode === 'split' && parsed ? splitRows(parsed.hunks) : null), [mode, parsed]);
  const headerBar = file && (
    <div className="cm-dv-head">
      <div className="cm-dv-file-info" title={file.path}>
        <span className="cm-git-badge" data-status={file.status} aria-label={file.status}>{LETTER[file.status]}</span>
        <span className="cm-dv-path">{file.path}</span>
        <Stats file={file} />
      </div>
      <SegmentedControl label="Diff layout" value={mode} onChange={onModeChange} className="cm-git-diff-mode"
        options={[{ value: 'unified', label: 'Unified' }, { value: 'split', label: 'Split' }]} />
    </div>
  );

  if (error) return <div className="cm-dv-wrap">{headerBar}<div className="cm-git-diff-state"><Notice tone="error">{error}</Notice></div></div>;
  if (loading) return <div className="cm-dv-wrap">{headerBar}<div className="cm-git-diff-state"><Spinner label="Loading diff" /></div></div>;
  if (!diff || !parsed) return <div className="cm-dv-wrap">{headerBar}<div className="cm-git-diff-state cm-muted">{empty}</div></div>;
  const path = diff.path;
  const notices = <>
    {(diff.binary || parsed.binary) && <Notice tone="info">Binary file — no text diff to show.</Notice>}
    {diff.truncated && <Notice tone="warn">This diff is large and was cut short.</Notice>}
  </>;
  if (!parsed.hunks.length) {
    return <div className="cm-dv-wrap">{headerBar}<div className="cm-git-diff-state">{notices}{!diff.binary && !parsed.binary && <span className="cm-muted">No line changes (mode, rename or empty file).</span>}</div></div>;
  }
  return <div className="cm-dv-wrap">
    {headerBar}{notices}
    <div className="cm-dv-scroll">
      <table className="cm-dv" data-mode={mode} aria-label={`Diff of ${path}`}>
        <colgroup>{mode === 'unified' ? <><col className="cm-dv-numcol" /><col className="cm-dv-numcol" /><col className="cm-dv-signcol" /><col /></> : <><col className="cm-dv-numcol" /><col /><col className="cm-dv-numcol" /><col /></>}</colgroup>
        <tbody>
          {mode === 'unified'
            ? parsed.hunks.map((hunk, h) => <Fragment key={h}>
              <tr className="cm-dv-hunk"><td colSpan={4}>{hunk.header}</td></tr>
              {hunk.lines.map((line, i) => <tr key={i} data-kind={line.kind}>
                <td className="cm-dv-num">{num(line, 'old')}</td>
                <td className="cm-dv-num">{num(line, 'new')}</td>
                <td className="cm-dv-sign" aria-hidden="true">{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''}</td>
                <td className="cm-dv-code"><Code text={line.text} path={path} />{eofMarker(line)}</td>
              </tr>)}
            </Fragment>)
            : rows!.map((row, i) => {
              if (row.type === 'hunk') return <tr key={i} className="cm-dv-hunk"><td colSpan={4}>{row.hunk.header}</td></tr>;
              const same = row.left === row.right && row.left !== null;
              const sharedCode = same ? <><Code text={row.left!.text} path={path} />{eofMarker(row.left!)}</> : null;
              return <tr key={i} data-kind={same ? 'context' : undefined}>
                <td className="cm-dv-num" data-kind={row.left?.kind}>{num(row.left, 'old')}</td>
                <td className="cm-dv-code" data-kind={row.left ? row.left.kind : 'empty'}>{sharedCode ?? (row.left && <><Code text={row.left.text} path={path} />{eofMarker(row.left)}</>)}</td>
                <td className="cm-dv-num" data-kind={row.right?.kind}>{num(row.right, 'new')}</td>
                <td className="cm-dv-code" data-kind={row.right ? row.right.kind : 'empty'}>{sharedCode ?? (row.right && <><Code text={row.right.text} path={path} />{eofMarker(row.right)}</>)}</td>
              </tr>;
            })}
        </tbody>
      </table>
    </div>
  </div>;
});

function DiffSplitPane({ files, selected, currentFile, onSelect, totals, diff, mode, onModeChange, loading, error, empty, resetKey }: {
  files: ChangedFile[]; selected: string | null; currentFile: ChangedFile | null; onSelect(path: string): void;
  totals?: { additions: number; deletions: number }; diff?: FileDiff; mode: DiffMode; onModeChange(mode: DiffMode): void;
  loading?: boolean; error?: string; empty: string; resetKey?: string;
}) {
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => { setCollapsed(false); }, [resetKey]);
  return <div className="cm-git-split" data-files-collapsed={collapsed || undefined}>
    <div className="cm-git-files" data-collapsed={collapsed || undefined}>
      <button type="button" className="cm-git-files-head" aria-expanded={!collapsed} onClick={() => setCollapsed(c => !c)}>
        <ChevronIcon open={!collapsed} />
        <span>{files.length} {files.length === 1 ? 'file' : 'files'}</span>
        {totals && <Stats file={totals} />}
      </button>
      {!collapsed && <ul className="cm-git-list" aria-label="Changed files">
        {files.map(file => <FileRow key={file.path} file={file} selected={file.path === selected} onSelect={() => onSelect(file.path)} />)}
      </ul>}
    </div>
    <div className="cm-git-diff">
      <DiffView diff={diff} file={currentFile} mode={mode} onModeChange={onModeChange} loading={loading} error={error} empty={empty} />
    </div>
  </div>;
}

function WorkingTree({ target, summary, mode, onModeChange, focus, refresh }: {
  target: GitTargetRef; summary: GitSummary & { status: GitStatus }; mode: DiffMode;
  onModeChange(mode: DiffMode): void; focus?: { path: string; key: number }; refresh: unknown;
}) {
  const { status } = summary;
  const [selected, setSelected] = useState<string | null>(null);
  const focused = useRef<number | undefined>(undefined);
  useEffect(() => {
    const match = focus && focus.key !== focused.current && status.files.find(f => sameRepoPath(f.path, focus.path, status.root));
    focused.current = focus?.key;
    if (match) { setSelected(match.path); return; }
    if (selected && status.files.some(f => f.path === selected)) return;
    setSelected(status.files[0]?.path ?? null);
  }, [status, focus?.key]);
  const currentFile = status.files.find(f => f.path === selected) ?? status.files[0] ?? null;
  const current = currentFile?.path ?? null;
  const diffs = useJson<{ files: FileDiff[] }>(current ? `${gitPath(target, 'diff')}?path=${encodeURIComponent(current)}&scope=all` : null, refresh);
  if (!status.files.length) {
    return <div className="cm-git-empty"><EmptyState icon={<BranchIcon />} title="Working tree clean">No uncommitted changes on {status.branch ?? 'this commit'}.</EmptyState></div>;
  }
  return <DiffSplitPane files={status.files} selected={current} currentFile={currentFile} onSelect={setSelected} totals={status.totals}
    diff={diffs.data?.files[0]} mode={mode} onModeChange={onModeChange} loading={diffs.loading} error={diffs.error}
    empty={current ? 'No diff for this file.' : 'Select a file to see its changes.'} />;
}

function Commits({ target, mode, onModeChange, refresh }: { target: GitTargetRef; mode: DiffMode; onModeChange(mode: DiffMode): void; refresh: unknown }) {
  const list = useJson<{ commits: CommitSummary[] }>(`${gitPath(target, 'commits')}?limit=50`, refresh);
  const [sha, setSha] = useState<string | null>(null);
  const [path, setPath] = useState<string | null>(null);
  const detail = useJson<CommitDetail>(sha ? `${gitPath(target, `commits/${encodeURIComponent(sha)}`)}?diffs=0` : null, refresh);
  const files = detail.data?.files ?? [];
  const currentFile = files.find(f => f.path === path) ?? files[0] ?? null;
  const currentPath = currentFile?.path ?? null;
  const diff = useJson<CommitDetail>(sha && currentPath ? `${gitPath(target, `commits/${encodeURIComponent(sha)}`)}?path=${encodeURIComponent(currentPath)}` : null, refresh);
  const totals = useMemo(() => files.reduce((a, f) => ({ additions: a.additions + f.additions, deletions: a.deletions + f.deletions }), { additions: 0, deletions: 0 }), [files]);
  if (list.error) return <div className="cm-git-pad"><Notice tone="error">{list.error}</Notice></div>;
  if (list.loading) return <div className="cm-git-diff-state"><Spinner label="Loading commits" /></div>;
  const commits = list.data?.commits ?? [];
  if (!commits.length) return <div className="cm-git-empty"><EmptyState icon={<GitCommitIcon />} title="No commits yet">Commit your first change to see history here.</EmptyState></div>;
  const chosen = commits.find(c => c.sha === sha);
  if (!chosen) {
    return <ul className="cm-git-commits" aria-label="Recent commits">
      {commits.map(c => <li key={c.sha}>
        <button type="button" className="cm-git-commit-item" onClick={() => { setSha(c.sha); setPath(null); }}>
          <code>{c.shortSha}</code><span className="cm-git-subject">{c.subject}</span>
          <span className="cm-muted cm-git-meta">{c.author} · {formatRelativeTime(c.timestamp)}</span>
        </button>
      </li>)}
    </ul>;
  }
  return <>
    <div className="cm-git-caption cm-git-commit-head">
      <Button variant="ghost" onClick={() => setSha(null)}>← All commits</Button>
      <span className="cm-git-subject" title={chosen.subject}><code>{chosen.shortSha}</code> {chosen.subject}</span>
      <span className="cm-muted cm-git-meta">{chosen.author} · {formatRelativeTime(chosen.timestamp)}</span>
    </div>
    {detail.error ? <div className="cm-git-pad"><Notice tone="error">{detail.error}</Notice></div>
      : detail.loading ? <div className="cm-git-diff-state"><Spinner label="Loading commit" /></div>
        : <DiffSplitPane files={files} selected={currentPath} currentFile={currentFile} onSelect={setPath} totals={totals}
          diff={diff.data?.diffs[0]} mode={mode} onModeChange={onModeChange} loading={diff.loading} error={diff.error}
          empty="This commit changes no files." resetKey={chosen.sha} />}
  </>;
}

const ChecksPill = ({ pr }: { pr: Pick<PullRequestSummary, 'checksState' | 'checksPassed' | 'checksFailed' | 'checksPending' | 'checksTotal'> }) =>
  pr.checksState === 'none' || !pr.checksTotal ? null
    : pr.checksState === 'pass' ? <Badge tone="success" dot>{pr.checksPassed}/{pr.checksTotal} checks</Badge>
      : pr.checksState === 'fail' ? <Badge tone="danger" dot>{pr.checksFailed} failed</Badge>
        : <Badge tone="warning" dot>{pr.checksPending} pending</Badge>;

const PrStateBadge = ({ pr }: { pr: Pick<PullRequestSummary, 'state' | 'isDraft'> }) =>
  pr.state === 'MERGED' ? <Badge tone="accent">Merged</Badge>
    : pr.state === 'CLOSED' ? <Badge tone="danger">Closed</Badge>
      : pr.isDraft ? <Badge tone="neutral">Draft</Badge> : <Badge tone="success">Open</Badge>;

const REVIEW_BADGES: Record<string, [BadgeTone, string]> = { APPROVED: ['success', 'Approved'], CHANGES_REQUESTED: ['warning', 'Changes requested'], REVIEW_REQUIRED: ['neutral', 'Review needed'] };
const ReviewBadge = ({ decision }: { decision: string | null }) => {
  const b = decision ? REVIEW_BADGES[decision] : undefined;
  return b ? <Badge tone={b[0]}>{b[1]}</Badge> : null;
};

const PASS_OUTCOMES = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAIL_OUTCOMES = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE']);

function PrDetailView({ target, prNumber, currentBranch, threadRunning, refresh, onBack, onMutated }: {
  target: GitTargetRef; prNumber: number; currentBranch: string | null; threadRunning: boolean; refresh: unknown; onBack(): void; onMutated(): void;
}) {
  const detail = useJson<{ pr: PullRequestDetail }>(gitPath(target, `prs/${prNumber}`), refresh);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [mergeMethod, setMergeMethod] = useState<'squash' | 'merge' | 'rebase'>('squash');
  const [comment, setComment] = useState('');

  const runAction = async (key: string, suffix: string, body: unknown = {}, successText = '') => {
    setBusy(key); setError(''); setFeedback('');
    try {
      await call(gitPath(target, `prs/${prNumber}/${suffix}`), jsonBody(body));
      if (successText) setFeedback(successText);
      onMutated();
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(''); }
  };

  const submitComment = (event: FormEvent) => {
    event.preventDefault();
    if (comment.trim()) void runAction('comment', 'comment', { body: comment.trim() }, 'Comment posted.').then(() => setComment(''));
  };

  const pr = detail.data?.pr;
  return <div className="cm-pr-detail">
    <div className="cm-git-caption cm-pr-detail-head">
      <Button variant="ghost" onClick={onBack}>← All PRs</Button>
      <span className="cm-pr-num">#{prNumber}</span>
      {pr?.url && <a className="cm-pr-ext" href={pr.url} target="_blank" rel="noopener noreferrer"><span>GitHub</span><ExternalLinkIcon /></a>}
    </div>
    {detail.error ? <div className="cm-git-pad"><Notice tone="error">{detail.error}</Notice></div>
      : detail.loading || !pr ? <div className="cm-git-diff-state"><Spinner label={`Loading pull request #${prNumber}`} /></div>
        : <div className="cm-pr-detail-body">
          <div className="cm-pr-title-block">
            <h3 className="cm-pr-title">{pr.title}</h3>
            <div className="cm-pr-badges">
              <PrStateBadge pr={pr} /><ChecksPill pr={pr} /><ReviewBadge decision={pr.reviewDecision} />
              {pr.mergeable === 'CONFLICTING' && <Badge tone="danger">Conflicts</Badge>}
            </div>
            <p className="cm-pr-meta">
              <code>{pr.headRefName}</code> → <code>{pr.baseRefName}</code> · by {pr.author} · <span className="cm-add">+{pr.additions}</span> <span className="cm-del">−{pr.deletions}</span> ({pr.changedFiles} {pr.changedFiles === 1 ? 'file' : 'files'})
            </p>
          </div>
          {error && <Notice tone="error">{error}</Notice>}
          {feedback && <Notice tone="info">{feedback}</Notice>}
          <div className="cm-pr-actions">
            {currentBranch !== pr.headRefName && pr.state === 'OPEN' && (
              <Button variant="secondary" disabled={!!busy || threadRunning} busy={busy === 'checkout'}
                title={threadRunning ? 'Wait for the current turn to finish' : `Check out ${pr.headRefName}`}
                onClick={() => void runAction('checkout', 'checkout', {}, `Checked out ${pr.headRefName}.`)}>Checkout branch</Button>
            )}
            {pr.state === 'OPEN' && pr.isDraft && (
              <Button variant="secondary" disabled={!!busy} busy={busy === 'ready'} onClick={() => void runAction('ready', 'ready', {}, 'Marked ready for review.')}>Mark ready</Button>
            )}
            {pr.state === 'OPEN' && !pr.isDraft && (
              <span className="cm-pr-merge-group">
                <Select aria-label="Merge method" value={mergeMethod} onChange={e => setMergeMethod(e.target.value as 'squash' | 'merge' | 'rebase')}
                  options={[{ value: 'squash', label: 'Squash' }, { value: 'merge', label: 'Merge' }, { value: 'rebase', label: 'Rebase' }]} />
                <Button variant="primary" disabled={!!busy || pr.mergeable === 'CONFLICTING'} busy={busy === 'merge'}
                  onClick={() => void runAction('merge', 'merge', { method: mergeMethod }, `Merged PR #${pr.number}.`)}>Merge</Button>
              </span>
            )}
            {pr.state === 'OPEN' && <Button variant="ghost" disabled={!!busy} busy={busy === 'close'} onClick={() => void runAction('close', 'close', {}, 'Pull request closed.')}>Close</Button>}
            {pr.state === 'CLOSED' && <Button variant="secondary" disabled={!!busy} busy={busy === 'reopen'} onClick={() => void runAction('reopen', 'reopen', {}, 'Pull request reopened.')}>Reopen</Button>}
          </div>
          {pr.checks.length > 0 && (
            <Disclosure title="Checks" summary={`${pr.checksPassed}/${pr.checksTotal} passed`} defaultOpen={pr.checksState === 'fail' || pr.checksState === 'pending'}>
              <ul className="cm-pr-checks">
                {pr.checks.map((check, i) => {
                  const outcome = (check.conclusion || check.status).toUpperCase();
                  const tone = PASS_OUTCOMES.has(outcome) ? 'success' : FAIL_OUTCOMES.has(outcome) ? 'danger' : 'warning';
                  return <li key={`${check.name}-${i}`} className="cm-pr-check-row">
                    <span className="cm-dot" data-tone={tone === 'success' ? 'ready' : tone === 'danger' ? 'off' : 'warn'} data-check-tone={tone} aria-hidden="true" />
                    <span className="cm-pr-check-name">{check.name}</span>
                    <span className="cm-muted cm-pr-check-status">{(check.conclusion || check.status).toLowerCase()}</span>
                    {check.url && <a className="cm-pr-check-link" href={check.url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${check.name}`}><ExternalLinkIcon /></a>}
                  </li>;
                })}
              </ul>
            </Disclosure>
          )}
          <section className="cm-pr-section">
            <h4 className="cm-branch-title">Description</h4>
            {pr.body.trim() ? <div className="cm-pr-description"><Markdown>{pr.body}</Markdown></div> : <p className="cm-muted">No description provided.</p>}
          </section>
          {pr.files.length > 0 && (
            <Disclosure title="Changed files" summary={String(pr.files.length)}>
              <ul className="cm-pr-files">
                {pr.files.map(file => <li key={file.path} className="cm-pr-file-row">
                  <span className="cm-pr-file-path" title={file.path}>{file.path}</span>
                  <Stats file={file} />
                </li>)}
              </ul>
            </Disclosure>
          )}
          <form className="cm-pr-comment" onSubmit={submitComment}>
            <TextField multiline rows={2} aria-label="Add a comment" placeholder={`Comment on #${pr.number}…`} value={comment} onChange={e => setComment(e.target.value)} />
            <div className="cm-branch-actions">
              <Button type="submit" variant="secondary" disabled={!comment.trim() || !!busy} busy={busy === 'comment'}>Comment</Button>
            </div>
          </form>
        </div>}
  </div>;
}

const PrRow = ({ pr, featured, onSelect }: { pr: PullRequestSummary; featured?: boolean; onSelect(): void }) => (
  <button type="button" className={`cm-pr-row${featured ? ' cm-pr-row-featured' : ''}`} onClick={onSelect}>
    <div className="cm-pr-row-top">
      <span className="cm-pr-num">#{pr.number}</span>
      <span className="cm-pr-row-title">{pr.title}</span>
      {!featured && pr.isDraft && <Badge tone="neutral">Draft</Badge>}
    </div>
    <div className="cm-pr-row-sub">
      {featured ? <><code>{pr.headRefName}</code> → <code>{pr.baseRefName}</code><Stats file={pr} /></> : <>
        <span>{pr.headRefName} → {pr.baseRefName}</span><span>·</span><span>{pr.author}</span>
        {pr.updatedAt && <><span>·</span><span>{formatRelativeTime(Date.parse(pr.updatedAt))}</span></>}
        <ChecksPill pr={pr} /><ReviewBadge decision={pr.reviewDecision} />
      </>}
    </div>
  </button>
);

function PullRequests({ target, summary, refresh, onMutated, onCountChange }: {
  target: GitTargetRef; summary: GitSummary & { status: GitStatus }; refresh: unknown; onMutated(): void; onCountChange(count: number | undefined): void;
}) {
  const list = useJson<PullRequestListResult>(gitPath(target, 'prs'), refresh);
  const [selectedPr, setSelectedPr] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [draftForm, setDraftForm] = useState({ title: '', body: '', base: summary.baseBranch ?? '', draft: false });
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState('');

  useEffect(() => { onCountChange(list.data?.available ? (list.data.prs.length || undefined) : undefined); }, [list.data, onCountChange]);
  const threadRunning = target.kind === 'thread' && target.thread.status === 'running';

  if (list.error) return <div className="cm-git-pad"><Notice tone="error">{list.error}</Notice></div>;
  if (list.loading || !list.data) return <div className="cm-git-diff-state"><Spinner label="Loading pull requests" /></div>;
  if (!list.data.available) {
    return <div className="cm-git-empty"><EmptyState icon={<PullRequestIcon />} title="Pull requests unavailable">
      {list.data.reason ?? 'Install and sign in to GitHub CLI (gh) to view and manage pull requests.'}
    </EmptyState></div>;
  }
  if (selectedPr !== null) {
    return <PrDetailView target={target} prNumber={selectedPr} currentBranch={list.data.currentBranch} threadRunning={threadRunning} refresh={refresh} onBack={() => setSelectedPr(null)} onMutated={onMutated} />;
  }

  const { currentBranch, currentPr, prs } = list.data;
  const canCreate = Boolean(currentBranch && !currentPr && currentBranch !== summary.baseBranch);
  const q = query.trim().toLowerCase();
  const visiblePrs = q ? prs.filter(pr => pr.title.toLowerCase().includes(q) || String(pr.number).includes(q) || pr.headRefName.toLowerCase().includes(q) || pr.author.toLowerCase().includes(q)) : prs;

  const submitCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!draftForm.title.trim()) return;
    setCreateBusy(true); setCreateError('');
    try {
      const res = await call<{ pr: PullRequestDetail }>(gitPath(target, 'prs'), jsonBody({
        title: draftForm.title.trim(), body: draftForm.body, ...(draftForm.base.trim() ? { base: draftForm.base.trim() } : {}), draft: draftForm.draft,
      }));
      setCreating(false); setDraftForm({ title: '', body: '', base: summary.baseBranch ?? '', draft: false }); onMutated(); setSelectedPr(res.pr.number);
    } catch (failure) { setCreateError(errorMessage(failure)); } finally { setCreateBusy(false); }
  };

  return <div className="cm-prs">
    {currentPr && (
      <section className="cm-pr-current" aria-label="Current branch pull request">
        <div className="cm-pr-current-head"><span className="cm-branch-title">This branch</span><PrStateBadge pr={currentPr} /><ChecksPill pr={currentPr} /></div>
        <PrRow pr={currentPr} featured onSelect={() => setSelectedPr(currentPr.number)} />
      </section>
    )}
    {canCreate && (
      <section className="cm-pr-create-box" aria-label="Create pull request">
        {!creating ? (
          <div className="cm-pr-create-bar">
            <span className="cm-muted">No PR for <code>{currentBranch}</code></span>
            <Button variant="secondary" icon={<PullRequestIcon />} onClick={() => {
              setDraftForm({ title: currentBranch!.replace(/^[^/]+\//, '').replace(/[-_]+/g, ' '), body: '', base: summary.baseBranch ?? '', draft: false });
              setCreating(true);
            }}>Create PR</Button>
          </div>
        ) : (
          <form className="cm-pr-create-form" onSubmit={e => void submitCreate(e)}>
            <h4 className="cm-branch-title">Create pull request for {currentBranch}</h4>
            {createError && <Notice tone="error">{createError}</Notice>}
            <TextField autoFocus aria-label="PR title" placeholder="Pull request title" value={draftForm.title} onChange={e => setDraftForm({ ...draftForm, title: e.target.value })} />
            <TextField aria-label="Base branch" placeholder={`Base branch (default: ${summary.baseBranch ?? 'main'})`} value={draftForm.base} onChange={e => setDraftForm({ ...draftForm, base: e.target.value })} />
            <TextField multiline rows={3} aria-label="PR description" placeholder="Description (optional)" value={draftForm.body} onChange={e => setDraftForm({ ...draftForm, body: e.target.value })} />
            <Checkbox label="Create as draft" checked={draftForm.draft} onChange={draft => setDraftForm({ ...draftForm, draft })} />
            <div className="cm-branch-actions">
              <Button variant="ghost" onClick={() => { setCreating(false); setCreateError(''); }}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={!draftForm.title.trim() || createBusy} busy={createBusy}>Create PR</Button>
            </div>
          </form>
        )}
      </section>
    )}
    <section className="cm-pr-list-section" aria-label="Open pull requests">
      {prs.length > 5 && <div className="cm-pr-search"><TextField type="search" aria-label="Filter pull requests" placeholder="Filter pull requests…" value={query} onChange={e => setQuery(e.target.value)} /></div>}
      {!prs.length ? <div className="cm-git-empty"><EmptyState icon={<PullRequestIcon />} title="No open pull requests">Open pull requests for this repository will appear here.</EmptyState></div>
        : !visiblePrs.length ? <p className="cm-muted cm-git-pad">No pull requests match “{query.trim()}”.</p>
          : <ul className="cm-pr-list">
            {visiblePrs.map(pr => <li key={pr.number}><PrRow pr={pr} onSelect={() => setSelectedPr(pr.number)} /></li>)}
          </ul>}
    </section>
  </div>;
}

/** Workspace `Git` tab: Changes, Commits, and Pull Requests for the active thread or selected draft project. */
export default function GitTab({ target, version, active, focus, sectionRequest }: {
  target: GitTargetRef | null; version: number; active: boolean;
  focus?: { path: string; key: number }; sectionRequest?: { section: GitSectionTab; key: number };
}) {
  const [source, setSource] = useState<GitSectionTab>(() => sectionRequest?.section ?? 'changes');
  const [mode, setMode] = useState<DiffMode>('unified');
  const [manual, setManual] = useState(0);
  const [prCount, setPrCount] = useState<number | undefined>(undefined);
  const [seen, setSeen] = useState(active);
  useEffect(() => { if (active) setSeen(true); }, [active]);
  useEffect(() => { if (focus) setSource('changes'); }, [focus?.key]);
  useEffect(() => { if (sectionRequest) setSource(sectionRequest.section); }, [sectionRequest?.key]);

  const cwd = target ? targetCwd(target) : '';
  const refresh = `${version}:${manual}:${target ? targetKey(target) : 'none'}`;
  const summary = useJson<GitSummary>(seen && target ? gitPath(target, 'status') : null, refresh);

  if (!target) {
    return <div className="cm-git"><div className="cm-git-empty"><EmptyState icon={<BranchIcon />} title="No project folder selected">Choose a project folder to inspect changes, commits, and pull requests.</EmptyState></div></div>;
  }
  const data = summary.data;
  if (summary.error) return <div className="cm-git"><div className="cm-git-pad"><Notice tone="error" actions={<Button variant="ghost" onClick={() => setManual(m => m + 1)}>Retry</Button>}>{summary.error}</Notice></div></div>;
  if (!data) return <div className="cm-git"><div className="cm-git-diff-state"><Spinner label="Loading git status" /></div></div>;
  if (!data.isRepo || !data.status) {
    return <div className="cm-git"><div className="cm-git-empty"><EmptyState icon={<BranchIcon />} title="Not a git repository">{cwd} is a plain folder. Files and Terminal still work here; run <code>git init</code> to track changes.</EmptyState></div></div>;
  }
  const status = data.status;

  return <div className="cm-git" data-source={source}>
    <div className="cm-git-toolbar">
      <Tabs label="Git source" value={source} onChange={setSource} idPrefix="cm-git-source" className="cm-git-tabs"
        tabs={[{ id: 'changes', label: 'Changes', badge: status.files.length || undefined }, { id: 'commits', label: 'Commits' }, { id: 'prs', label: 'PRs', badge: prCount }]} />
      <span className="cm-git-toolbar-end"><IconButton label="Refresh git" icon={<Icon name="retry" />} onClick={() => setManual(m => m + 1)} /></span>
    </div>
    <div className="cm-git-content">
      {source === 'changes' && <WorkingTree target={target} summary={{ ...data, status }} mode={mode} onModeChange={setMode} focus={focus} refresh={refresh} />}
      {source === 'commits' && <Commits target={target} mode={mode} onModeChange={setMode} refresh={refresh} />}
      {source === 'prs' && <PullRequests target={target} summary={{ ...data, status }} refresh={refresh} onMutated={() => setManual(m => m + 1)} onCountChange={setPrCount} />}
    </div>
  </div>;
}
