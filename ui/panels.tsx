// Popover widgets for the indicators: branch and worktrees, delegations, plan usage.
import { useState } from 'react';
import { Badge, Button, EmptyState, Field, Meter, Notice, Select, Spinner, TextField, type BadgeTone } from '@geode/ui';
import { invalidate, post, useRouteCall, useShared } from './store';
import { HARNESS_LABELS, HARNESS_ORDER, type BranchList, type DelegationSummary, type GitSummary, type HarnessId, type HarnessView, type RateLimitReport } from './types';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Run an owner action through a route, then refresh git and delegation data. */
function useAction() {
  const call = useRouteCall();
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [done, setDone] = useState('');
  const run = async (name: string, path: string, body: unknown, success: (result: any) => string) => {
    setBusy(name); setError(''); setDone('');
    try { const value = await call<{ result: unknown }>(path, post(body)); setDone(success(value.result)); invalidate('/git'); return true; }
    catch (reason) { setError(message(reason)); return false; }
    finally { setBusy(''); }
  };
  return { busy, error, done, run, clear: () => { setError(''); setDone(''); } };
}

export function BranchPanel({ chatId, summary }: { chatId: string; summary: Extract<GitSummary, { repo: true }>; close(): void }) {
  const list = useShared<BranchList>(`/git/branches?chat=${encodeURIComponent(chatId)}`);
  const action = useAction();
  const [target, setTarget] = useState(''), [name, setName] = useState('');
  const others = list.value?.branches.filter(branch => !branch.current) ?? [];
  const tracking = summary.upstream ? `${summary.upstream}${summary.ahead || summary.behind ? ` · ${[summary.ahead && `${summary.ahead} ahead`, summary.behind && `${summary.behind} behind`].filter(Boolean).join(', ')}` : ' · up to date'}` : 'No upstream yet';
  const busy = !!action.busy || summary.running.length > 0;
  return <div className="code-mode-panel" data-panel="branch">
    <header className="code-mode-panel-head">
      <strong>{summary.branch ?? 'Detached HEAD'}</strong>
      <span className="code-mode-muted">{tracking}</span>
    </header>
    {summary.running.length > 0 && <Notice tone="info">“{summary.running[0]!.title}” is running here; switching and committing wait until it finishes.</Notice>}
    {action.error && <Notice tone="error">{action.error}</Notice>}
    {action.done && <Notice tone="info">{action.done}</Notice>}
    <div className="code-mode-panel-actions">
      <Button variant={summary.ahead > 0 || !summary.upstream ? 'primary' : 'secondary'} busy={action.busy === 'push'} disabled={!!action.busy || !summary.branch || !summary.head} onClick={() => void action.run('push', '/git/push', { chat: chatId }, result => `Pushed ${result.branch} to ${result.upstream}.`)}>Push</Button>
    </div>
    <form className="code-mode-panel-row" onSubmit={event => { event.preventDefault(); if (target) void action.run('switch', '/git/switch', { chat: chatId, branch: target }, () => `Switched to ${target}.`).then(ok => { if (ok) setTarget(''); }); }}>
      <Field label="Switch branch">
        <Select value={target} disabled={busy || !others.length} onChange={event => setTarget(event.target.value)} options={[{ value: '', label: others.length ? 'Choose a branch…' : list.loading ? 'Loading…' : 'No other branches' }, ...others.map(branch => ({ value: branch.name, label: branch.name }))]} />
      </Field>
      <Button type="submit" busy={action.busy === 'switch'} disabled={busy || !target}>Switch</Button>
    </form>
    <form className="code-mode-panel-row" onSubmit={event => { event.preventDefault(); const value = name.trim(); if (value) void action.run('create', '/git/branch', { chat: chatId, name: value }, () => `Created and switched to ${value}.`).then(ok => { if (ok) setName(''); }); }}>
      <Field label="New branch">
        <TextField value={name} disabled={busy} onChange={event => setName(event.target.value)} placeholder="feature/name" spellCheck={false} maxLength={200} />
      </Field>
      <Button type="submit" busy={action.busy === 'create'} disabled={busy || !name.trim()}>Create</Button>
      <span className="code-mode-muted code-mode-row-note">Starts from the current commit; uncommitted changes come along.</span>
    </form>
    <section className="code-mode-panel-list" aria-label="Worktrees">
      <h3>Worktrees</h3>
      {list.error && <Notice tone="error">{list.error}</Notice>}
      {!list.value && !list.error && <Spinner size="small" label="Loading worktrees" />}
      {list.value && <ul>{list.value.worktrees.filter(tree => !tree.bare).map(tree => <li key={tree.path}>
        <span className="code-mode-path" title={tree.path}>{tree.path}</span>
        <span className="code-mode-muted">{tree.branch ?? (tree.detached ? 'detached' : '—')}{tree.main ? ' · main worktree' : ''}{tree.prunable ? ' · folder missing' : ''}{tree.locked ? ' · locked' : ''}</span>
      </li>)}</ul>}
    </section>
  </div>;
}

const STATUS: Record<DelegationSummary['status'], { label: string; tone: BadgeTone }> = {
  running: { label: 'Running', tone: 'accent' }, completed: { label: 'Done', tone: 'success' }, failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Stopped', tone: 'neutral' }, refused: { label: 'Refused', tone: 'warning' }, stopped: { label: 'Stopped by guard', tone: 'warning' },
  interrupted: { label: 'Interrupted', tone: 'warning' },
};

const elapsed = (from: number, to = Date.now()) => {
  const seconds = Math.max(0, Math.round((to - from) / 1000));
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
};

export function DelegationsPanel({ delegations, refresh }: { delegations: DelegationSummary[]; refresh(): Promise<void> }) {
  const call = useRouteCall();
  const [error, setError] = useState(''), [stopping, setStopping] = useState('');
  const stop = async (id: string) => {
    setStopping(id); setError('');
    try { await call('/delegations/stop', post({ id })); await refresh(); }
    catch (reason) { setError(message(reason)); }
    finally { setStopping(''); }
  };
  return <div className="code-mode-panel" data-panel="delegations">
    <header className="code-mode-panel-head"><strong>Delegations</strong><span className="code-mode-muted">Harnesses act under their own permission rules.</span></header>
    {error && <Notice tone="error">{error}</Notice>}
    {!delegations.length ? <EmptyState title="No delegations yet">Substantial changes in this chat go to your default harness.</EmptyState>
      : <ul className="code-mode-delegations">{delegations.slice(0, 12).map(item => <li key={item.id} data-status={item.status}>
        <div className="code-mode-delegation-head">
          <Badge tone={STATUS[item.status].tone} dot>{STATUS[item.status].label}</Badge>
          <strong title={item.title}>{item.title}</strong>
          {item.status === 'running' && <Button variant="ghost" busy={stopping === item.id} onClick={() => void stop(item.id)} aria-label={`Stop ${item.title}`}>Stop</Button>}
        </div>
        <span className="code-mode-muted">{HARNESS_LABELS[item.harness]} · {elapsed(item.startedAt, item.endedAt)}{item.worktree ? ` · worktree ${item.worktree.branch ?? ''}` : ''}{item.status !== 'running' ? ` · ${item.files} ${item.files === 1 ? 'file' : 'files'}` : ''}</span>
        {item.status === 'running' && item.progress && <span className="code-mode-progress">{item.progress}</span>}
        {item.error && item.status !== 'completed' && <span className="code-mode-progress">{item.error}</span>}
      </li>)}</ul>}
  </div>;
}

const WINDOW_LABELS: Record<string, string> = { five_hour: '5-hour window', seven_day: 'Weekly window', primary: 'Short window', secondary: 'Long window' };
const windowLabel = (report: RateLimitReport) => {
  const minutes = report.windowMinutes;
  if (!minutes) return WINDOW_LABELS[report.window] ?? report.window;
  if (minutes === 7 * 24 * 60) return 'Weekly window';
  return minutes < 24 * 60 ? `${Math.round(minutes / 60)}-hour window` : `${Math.round(minutes / 1440)}-day window`;
};
const resets = (report: RateLimitReport) => report.resetsAt ? `resets ${new Date(report.resetsAt * 1000).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : '';

/** The busiest reported window, for the indicator. */
export function usageHeadline(view: HarnessView): { short: string; label: string } | undefined {
  let best: { harness: string; report: RateLimitReport } | undefined;
  for (const harness of HARNESS_ORDER) for (const report of view.usage[harness]?.reports ?? []) {
    if (report.usedPercent === undefined) continue;
    if (!best || report.usedPercent > (best.report.usedPercent ?? 0)) best = { harness, report };
  }
  if (!best) return HARNESS_ORDER.some(id => view.detections[id]?.usable) ? { short: 'Usage', label: 'no plan usage reported yet' } : undefined;
  const name = HARNESS_LABELS[best.harness as keyof typeof HARNESS_LABELS];
  return { short: `${name} ${Math.round(best.report.usedPercent!)}%`, label: `${name} ${windowLabel(best.report).toLowerCase()} ${Math.round(best.report.usedPercent!)}% used` };
}

/** One harness's reported plan windows, or nothing when it reported none. */
export function HarnessUsage({ entry }: { entry?: HarnessView['usage'][HarnessId] }) {
  if (!entry?.reports.length) return null;
  return <>
    {entry.reports.map(report => <Meter key={report.window} label={windowLabel(report)} value={report.usedPercent ?? 0} tone="auto" valueText={`${Math.round(report.usedPercent ?? 0)}%${resets(report) ? ` · ${resets(report)}` : ''}`} />)}
    {entry.source === 'last-run' && <span className="code-mode-muted">From the last delegation, {new Date(entry.at).toLocaleString(undefined, { hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' })}.</span>}
  </>;
}

export function UsageList({ view }: { view: HarnessView }) {
  return <ul className="code-mode-usage">{HARNESS_ORDER.map(id => {
    const detection = view.detections[id], usage = view.usage[id];
    return <li key={id}>
      <div className="code-mode-delegation-head"><strong>{HARNESS_LABELS[id]}</strong><span className="code-mode-muted">{detection?.usable ? detection.version ?? 'Ready' : detection?.problem ?? 'Not checked'}</span></div>
      {usage?.reports.length ? <HarnessUsage entry={usage} />
        : detection?.usable && <span className="code-mode-muted">{id === 'agy' || id === 'pi' ? `${HARNESS_LABELS[id]} reports no plan windows.` : 'No usage reported yet; it appears after the first delegation.'}</span>}
    </li>;
  })}</ul>;
}

export function UsagePanel({ view }: { view: HarnessView }) {
  return <div className="code-mode-panel" data-panel="usage">
    <header className="code-mode-panel-head"><strong>Plan usage</strong><span className="code-mode-muted">As each harness reports it.</span></header>
    <UsageList view={view} />
  </div>;
}
