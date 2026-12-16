import { useEffect, useState, type MouseEvent } from 'react';
import { Badge, Button, Icon, type BadgeTone } from '@geode/ui';
import { HARNESS_NAMES, type DelegationRecord, type HarnessId, type TimelineEventRecord } from '../shared/types';
import { formatDuration } from './format';
import { call, jsonBody, reportError, useCodeStore } from './store';

export interface DelegationCardProps {
  parentThreadId: string;
  event: TimelineEventRecord;
  delegation?: DelegationRecord;
  onOpen(childThreadId: string, title: string): void;
}

/** A delegated subagent in the parent timeline: CLI, isolation, live status, Stop and Open. */
export default function DelegationCard({ parentThreadId, event, delegation, onOpen }: DelegationCardProps) {
  const { data } = useCodeStore(false);
  const payload = event.payload as { delegationId?: string; childThreadId?: string; title?: string; harness?: HarnessId; model?: string; isolation?: 'shared' | 'worktree'; status?: DelegationRecord['status'] };
  const childId = delegation?.childThreadId ?? payload.childThreadId;
  const taskId = delegation?.id ?? payload.delegationId;
  const child = data.threads.find(thread => thread.id === childId);
  const title = child?.title ?? delegation?.title ?? payload.title ?? 'Delegated task';
  const status = delegation?.status ?? payload.status ?? 'working';
  const harness = delegation?.harness ?? payload.harness;
  const model = delegation?.model ?? payload.model;
  const isolation = delegation?.isolation ?? payload.isolation ?? 'shared';
  const needsYou = status === 'working' && (!!child?.needsYou || (data.details[parentThreadId]?.pendingRequests ?? []).some(request => request.childThreadId === childId && request.status === 'pending'));
  const [now, setNow] = useState(Date.now());
  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    if (status !== 'working') return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [status]);
  const started = delegation?.createdAt ?? event.createdAt;
  const [label, tone]: [string, BadgeTone] = needsYou ? ['Needs you', 'warning']
    : status === 'working' ? ['Working', 'accent'] : status === 'result_available' ? ['Done', 'success'] : status === 'failed' ? ['Failed', 'danger'] : ['Cancelled', 'neutral'];
  const open = () => { if (childId) onOpen(childId, title); };
  const stop = async (click: MouseEvent) => {
    click.stopPropagation();
    if (!taskId) return;
    setStopping(true);
    try { await call(`/threads/${encodeURIComponent(parentThreadId)}/delegations/${encodeURIComponent(taskId)}/cancel`, jsonBody({})); }
    catch (error) { reportError(error); }
    finally { setStopping(false); }
  };
  return <div className="cm-delegation-card" data-status={needsYou ? 'needs-you' : status} onClick={event => { if (!(event.target as HTMLElement).closest('button')) open(); }}>
    <div className="cm-delegation-head">
      <Badge tone={tone} dot>{label}</Badge>
      <span className="cm-delegation-title" title={title}>{title}</span>
      <span className="cm-muted cm-delegation-time">{formatDuration(Math.max(0, (delegation?.finishedAt ?? (status === 'working' ? now : started)) - started), '0s')}</span>
    </div>
    <div className="cm-delegation-meta">
      {harness && <Badge tone="neutral">{HARNESS_NAMES[harness] ?? harness}</Badge>}
      {model && <span className="cm-muted cm-delegation-model">{model}</span>}
      <Badge tone={isolation === 'worktree' ? 'accent' : 'neutral'}>{isolation}</Badge>
      <span className="cm-delegation-actions">
        {status === 'working' && taskId && <Button variant="ghost" icon={<Icon name="stop" />} busy={stopping} onClick={stop} aria-label={`Stop ${title}`}>Stop</Button>}
        <Button variant="secondary" disabled={!childId} onClick={open} aria-label={`Open ${title}`}>Open</Button>
      </span>
    </div>
    {delegation?.summary && <p className="cm-delegation-summary">{delegation.summary}</p>}
  </div>;
}
