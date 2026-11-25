// The Changes widget (D4): the working-tree diff by file, each change attributed to the
// delegation that made it, and Commit. No per-file discard and no hunk staging.
import { useState } from 'react';
import { Badge, Button, EmptyState, FloatingWidget, IconButton, Icon, Notice, Spinner, TextField, useCurrentChat } from '@geode/ui';
import { useRefreshKey } from './CodeBar';
import { invalidate, openPanel, post, useCodeState, usePanel, useRouteCall, useShared } from './store';
import { HARNESS_LABELS, type FileDiff, type GitFile, type GitSummary } from './types';

const STATUS_LETTER: Record<string, string> = { modified: 'M', added: 'A', deleted: 'D', untracked: 'U', conflicted: '!', 'type-changed': 'T' };

function Patch({ chatId, path, refreshKey }: { chatId: string; path: string; refreshKey: unknown }) {
  const diff = useShared<{ files: FileDiff[] }>(`/git/diff?chat=${encodeURIComponent(chatId)}&path=${encodeURIComponent(path)}`, 0, refreshKey);
  if (diff.error) return <Notice tone="error">{diff.error}</Notice>;
  if (!diff.value) return <Spinner size="small" label={`Loading ${path}`} />;
  const file = diff.value.files[0];
  if (!file) return <p className="code-mode-muted">No longer changed.</p>;
  if (file.binary) return <p className="code-mode-muted">Binary file.</p>;
  const lines = file.patch.replace(/\n$/, '').split('\n');
  const start = lines.findIndex(line => line.startsWith('@@'));
  return <pre className="code-mode-patch" aria-label={`Diff of ${path}`}>{(start === -1 ? lines : lines.slice(start)).map((line, index) => <span key={index} data-line={line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : undefined}>{line || ' '}{'\n'}</span>)}{file.truncated && <span data-line="hunk">… diff shortened</span>}</pre>;
}

/** In a delegation's group, whether the owner (or another run) edited the file again afterwards. */
function EditedSince({ file }: { file: GitFile }) {
  if (!file.delegation?.changedSince) return null;
  return <span className="code-mode-attribution">Changed again since this delegation ended</span>;
}

function FileRow({ chatId, file, refreshKey }: { chatId: string; file: GitFile; refreshKey: unknown }) {
  const [open, setOpen] = useState(false);
  return <li data-status={file.status}>
    <button type="button" className="code-mode-file" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span className="code-mode-file-status" title={file.status} aria-label={file.status}>{STATUS_LETTER[file.status] ?? '?'}</span>
      <span className="code-mode-path" title={file.path}>{file.path}</span>
      <span className="code-mode-file-stat">{file.binary ? 'bin' : <><span className="code-mode-add">+{file.additions}</span><span className="code-mode-del">−{file.deletions}</span></>}</span>
    </button>
    <EditedSince file={file} />
    {open && <Patch chatId={chatId} path={file.path} refreshKey={refreshKey} />}
  </li>;
}

function ChangesBody({ chatId, summary }: { chatId: string; summary: GitSummary | undefined }) {
  const call = useRouteCall();
  const [text, setText] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''), [done, setDone] = useState('');
  if (!summary) return <Spinner size="small" label="Loading changes" />;
  if (!summary.repo) return <EmptyState title="Not a git repository">This chat's folder is not tracked by git.</EmptyState>;
  const running = summary.running[0];
  const groups = new Map<string, GitFile[]>();
  for (const file of summary.files) {
    const key = file.delegation ? `${file.delegation.id}:${file.delegation.confidence ?? 'observed'}` : '';
    groups.set(key, [...(groups.get(key) ?? []), file]);
  }
  const commit = async () => {
    setBusy(true); setError(''); setDone('');
    try {
      const value = await call<{ result: { sha: string; files: number } }>('/git/commit', post({ chat: chatId, message: text }));
      setText(''); setDone(`Committed ${value.result.files} ${value.result.files === 1 ? 'file' : 'files'} as ${value.result.sha.slice(0, 7)}.`);
      invalidate('/git');
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  return <>
    {running && <Notice tone="info">“{running.title}” ({HARNESS_LABELS[running.harness]}) is still working here.</Notice>}
    {error && <Notice tone="error">{error}</Notice>}
    {done && <Notice tone="info">{done}</Notice>}
    {!summary.files.length ? <EmptyState title="Working tree clean">No uncommitted changes on {summary.branch ?? 'this commit'}.</EmptyState>
      : <div className="code-mode-files">{[...groups].map(([key, files]) => {
        const by = files[0]!.delegation, observed = by && by.confidence !== 'reported';
        return <section key={key || 'owner'} aria-label={by ? `${observed ? 'Observed during' : 'Reported by'} ${by.title}` : 'Changed outside delegations'}>
          <h3>{by ? <><Badge tone={observed ? 'neutral' : 'accent'}>{HARNESS_LABELS[by.harness]}</Badge> {by.title}{observed && <Badge>Observed</Badge>}</> : 'Not from a delegation'}</h3>
          {observed && <p className="code-mode-attribution-note">Changed during this delegation; the harness did not report editing these files.</p>}
          <ul>{files.map(file => <FileRow key={file.path} chatId={chatId} file={file} refreshKey={summary} />)}</ul>
        </section>;
      })}</div>}
    {summary.files.length > 0 && <form className="code-mode-commit" onSubmit={event => { event.preventDefault(); if (text.trim()) void commit(); }}>
      <TextField multiline rows={2} aria-label="Commit message" placeholder="Commit message" value={text} disabled={busy || !!running} maxLength={10_000} onChange={event => setText(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && text.trim()) { event.preventDefault(); void commit(); } }} />
      <Button type="submit" variant="primary" busy={busy} disabled={!text.trim() || !!running}>Commit all</Button>
    </form>}
  </>;
}

/** Shown from the Changes indicator while the code chat that opened it is on screen. */
export default function ChangesWidget() {
  const panel = usePanel();
  const state = useCodeState();
  const { chat } = useCurrentChat();
  const refresh = useRefreshKey();
  const codeChat = !!(chat && state.shardId && chat.marks?.includes(state.shardId));
  const chatId = panel.open === 'changes' && codeChat && chat?.id === panel.chatId ? chat?.id : undefined;
  const summary = useShared<GitSummary>(chatId ? `/git?chat=${encodeURIComponent(chatId)}` : null, 5_000, refresh);
  if (!chatId) return null;
  const repo = summary.value?.repo ? summary.value : undefined;
  return <FloatingWidget id="changes" label="Changes" className="code-mode-widget" handle={<span className="code-mode-widget-title">Changes{repo ? ` · ${repo.branch ?? 'detached'}` : ''}{repo?.totals.files ? <span className="code-mode-muted"> {repo.totals.files} {repo.totals.files === 1 ? 'file' : 'files'}</span> : null}</span>}>
    <div className="code-mode-widget-body">
      <IconButton className="code-mode-widget-close" label="Close Changes" icon={<Icon name="close" />} onClick={() => openPanel(null)} />
      {summary.error && <Notice tone="error">{summary.error}</Notice>}
      <ChangesBody chatId={chatId} summary={summary.value} />
    </div>
  </FloatingWidget>;
}
