// The composer wrap: a centered Chat / Code pill toggle below the composer on new chats, and a
// compact Code indicator with git, delegation and usage chips above the composer on code chats.
import { forwardRef, useMemo, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Popover, Spinner, openShardDetail, useConnection, useCurrentChat, useServer } from '@geode/ui';
import { BranchPanel, DelegationsPanel, UsagePanel, usageHeadline } from './panels';
import { BranchIcon, CodeIcon, DiffIcon, GaugeIcon, HarnessIcon } from './icons';
import { chooseView, openPanel, useCodeState, usePanel, useRouteCall, useShared, useThrottled, type View } from './store';
import type { DelegationSummary, GitSummary, HarnessView } from './types';

type ChipProps = ButtonHTMLAttributes<HTMLButtonElement> & { icon: ReactNode; active?: boolean };
/** A compact indicator button in the composer bar. */
const Chip = forwardRef<HTMLButtonElement, ChipProps>(function Chip({ icon, active, children, className, ...rest }, ref) {
  return <button ref={ref} type="button" className={`code-mode-chip${className ? ` ${className}` : ''}`} data-state={active ? 'active' : undefined} {...rest}>{icon}<span className="code-mode-chip-text">{children}</span></button>;
});

function ModeToggle({ view, disabled }: { view: View; disabled: boolean }) {
  const call = useRouteCall();
  const option = (value: View, label: string, hint: string) => <button type="button" className="code-mode-option" data-option={value} aria-pressed={view === value} data-state={view === value ? 'on' : undefined} disabled={disabled} title={hint} onClick={() => void chooseView(call, value)}>{label}</button>;
  return <div className="code-mode-toggle" role="group" aria-label="Chat mode">
    {option('chat', 'Chat', 'Start an ordinary chat')}
    {option('code', 'Code', 'Start a Code Mode chat')}
  </div>;
}

/** Refreshes shared data after server changes (throttled) and Code Mode signals. */
export function useRefreshKey() {
  const { cursor } = useServer();
  const connection = useConnection();
  const throttled = useThrottled(cursor, 2_000);
  return `${throttled}:${connection}`;
}

function Indicators({ chatId }: { chatId?: string }) {
  const state = useCodeState();
  const refresh = useRefreshKey();
  const panel = usePanel();
  const git = useShared<GitSummary>(chatId && (state.indicators.branch || state.indicators.changes) ? `/git?chat=${encodeURIComponent(chatId)}` : null, 5_000, refresh);
  const delegations = useShared<{ delegations: DelegationSummary[] }>(chatId && state.indicators.delegations ? `/delegations?chat=${encodeURIComponent(chatId)}` : null, 4_000, refresh);
  const harnesses = useShared<HarnessView>(state.indicators.usage ? '/harnesses' : null, 60_000, refresh);
  const summary = git.value?.repo ? git.value : undefined;
  const running = delegations.value?.delegations.filter(item => item.status === 'running') ?? [];
  const usage = useMemo(() => harnesses.value ? usageHeadline(harnesses.value) : undefined, [harnesses.value]);
  const changesOpen = panel.open === 'changes' && panel.chatId === chatId;
  return <>
    {summary && state.indicators.branch && <Popover label="Branch and worktrees" align="start" className="code-mode-popover" trigger={props => <Chip {...props} icon={<BranchIcon />} aria-label={`Branch ${summary.branch ?? 'detached'}${summary.ahead ? `, ${summary.ahead} ahead` : ''}${summary.behind ? `, ${summary.behind} behind` : ''}`}>
      {summary.branch ?? `detached ${summary.head?.slice(0, 7) ?? ''}`}{summary.ahead > 0 && <span className="code-mode-count">↑{summary.ahead}</span>}{summary.behind > 0 && <span className="code-mode-count">↓{summary.behind}</span>}
    </Chip>}>{close => <BranchPanel chatId={chatId!} summary={summary} close={close} />}</Popover>}
    {summary && state.indicators.changes && <Chip icon={<DiffIcon />} active={changesOpen} aria-pressed={changesOpen} aria-label={`${summary.totals.files} changed ${summary.totals.files === 1 ? 'file' : 'files'}: open Changes`} onClick={() => openPanel(changesOpen ? null : 'changes', chatId)}>
      {summary.totals.files ? <>{summary.totals.files} {summary.totals.files === 1 ? 'file' : 'files'}<span className="code-mode-add">+{summary.totals.additions}</span><span className="code-mode-del">−{summary.totals.deletions}</span></> : 'No changes'}
    </Chip>}
    {chatId && state.indicators.delegations && (delegations.value?.delegations.length ?? 0) > 0 && <Popover label="Delegations" align="start" className="code-mode-popover" trigger={props => <Chip {...props} icon={running.length ? <Spinner size="small" /> : <HarnessIcon />} aria-label={running.length ? `${running.length} running ${running.length === 1 ? 'delegation' : 'delegations'}` : 'Delegations'}>
      {running.length ? `${running.length} running` : 'Delegations'}
    </Chip>}>{() => <DelegationsPanel delegations={delegations.value?.delegations ?? []} refresh={delegations.refresh} />}</Popover>}
    {state.indicators.usage && usage && <Popover label="Plan usage" align="end" className="code-mode-popover" trigger={props => <Chip {...props} icon={<GaugeIcon />} aria-label={`Plan usage: ${usage.label}`}>{usage.short}</Chip>}>
      {() => <UsagePanel view={harnesses.value!} />}
    </Popover>}
  </>;
}

export default function CodeBar() {
  const state = useCodeState();
  const { chat } = useCurrentChat();
  if (!chat) {
    return <div className="code-mode-switcher" data-view={state.view} role="toolbar" aria-label="Code Mode">
      <ModeToggle view={state.view} disabled={!state.loaded} />
      {state.error && <span role="alert" className="code-mode-error">{state.error}</span>}
    </div>;
  }
  const codeChat = !!(state.shardId && chat.marks?.includes(state.shardId));
  if (!codeChat) return null;
  return <div className="code-mode-bar" data-mode="code" role="toolbar" aria-label="Code Mode">
    <button type="button" className="code-mode-pill" title="Code Mode settings" aria-label={`${state.label}: open Code Mode settings`} onClick={() => openShardDetail(state.shardId ?? 'code', 'settings')}>
      <CodeIcon />
      <span>{state.label}</span>
    </button>
    <Indicators chatId={chat.id} />
    {state.error && <span role="alert" className="code-mode-error">{state.error}</span>}
  </div>;
}
