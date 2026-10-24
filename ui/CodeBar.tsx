// The composer wrap (D4): the chat/code toggle, this chat's mode badge and, in code view, the
// branch, changes, delegations and usage indicators, each opening its widget.
import { forwardRef, useMemo, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Badge, Popover, Spinner, useConnection, useCurrentChat, useServer } from '@geode/ui';
import { BranchPanel, DelegationsPanel, UsagePanel, usageHeadline } from './panels';
import { BranchIcon, ChatIcon, CodeIcon, DiffIcon, GaugeIcon, HarnessIcon } from './icons';
import { chooseView, openPanel, useCodeState, useInvalidation, usePanel, useRouteCall, useShared, useThrottled, type View } from './store';
import type { DelegationSummary, GitSummary, HarnessView } from './types';

type ChipProps = ButtonHTMLAttributes<HTMLButtonElement> & { icon: ReactNode; active?: boolean };
/** A compact indicator button in the composer bar. */
const Chip = forwardRef<HTMLButtonElement, ChipProps>(function Chip({ icon, active, children, className, ...rest }, ref) {
  return <button ref={ref} type="button" className={`code-mode-chip${className ? ` ${className}` : ''}`} data-state={active ? 'active' : undefined} {...rest}>{icon}<span className="code-mode-chip-text">{children}</span></button>;
});

function ViewToggle({ view, disabled, draft }: { view: View; disabled: boolean; draft: boolean }) {
  const call = useRouteCall();
  const option = (value: View, label: string, icon: ReactNode, hint: string) => <button type="button" aria-pressed={view === value} data-state={view === value ? 'on' : undefined} disabled={disabled} title={hint} onClick={() => void chooseView(call, value)}>{icon}<span>{label}</span></button>;
  return <div className="code-mode-toggle" role="group" aria-label="View">
    {option('chat', 'Chat', <ChatIcon />, draft ? 'Chat view: new chats are ordinary chats' : 'Chat view')}
    {option('code', 'Code', <CodeIcon />, draft ? 'Code view: new chats are code chats' : 'Code view: git and delegation indicators')}
  </div>;
}

/** Refreshes shared data after server changes (throttled) and Code Mode signals. */
export function useRefreshKey() {
  const { cursor } = useServer();
  const connection = useConnection();
  const throttled = useThrottled(cursor, 2_000);
  const invalidations = useInvalidation();
  return `${throttled}:${invalidations}:${connection}`;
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
  const codeChat = !!(chat && state.shardId && chat.marks?.includes(state.shardId));
  return <div className="code-mode-bar" data-view={state.view} role="toolbar" aria-label="Code Mode">
    <ViewToggle view={state.view} disabled={!state.loaded} draft={!chat} />
    {chat && (codeChat || state.view === 'code') && <Badge tone={codeChat ? 'accent' : 'neutral'} className="code-mode-badge" title={codeChat ? `This chat started in ${state.label} mode and keeps it` : 'This chat started in chat mode and keeps chat behaviour'}>{codeChat ? `${state.label} chat` : 'Plain chat'}</Badge>}
    {state.view === 'code' && <Indicators chatId={chat?.id} />}
    {!chat && state.view === 'code' && <span className="code-mode-hint">New chats start in {state.label} mode</span>}
    {state.error && <span role="alert" className="code-mode-error">{state.error}</span>}
  </div>;
}
