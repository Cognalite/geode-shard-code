import { useEffect } from 'react';
import { Badge, Spinner } from '@geode/ui';
import { HARNESS_NAMES } from '../shared/types';
import Composer from './Composer';
import { BranchIcon, WorktreeIcon } from './icons';
import PendingCards from './PendingCards';
import { useCodeStore, watchDetail } from './store';
import Timeline, { type TimelineProps } from './Timeline';

/** The `Subagent` workspace tab: a delegated child thread's timeline, pending cards and its own composer. */
export default function SubagentTab({ threadId, onOpenFile, onOpenPreview }: { threadId: string } & Pick<TimelineProps, 'onOpenFile' | 'onOpenPreview'>) {
  const { data } = useCodeStore(false);
  useEffect(() => watchDetail(threadId), [threadId]);
  const thread = data.threads.find(entry => entry.id === threadId);
  const detail = data.details[threadId];
  if (!thread || !detail) return <div className="cm-center"><Spinner label="Loading subagent" /></div>;
  const status = thread.needsYou ? ['Needs you', 'warning'] as const : thread.status === 'running' ? ['Working', 'accent'] as const : thread.status === 'error' ? ['Failed', 'danger'] as const : ['Idle', 'neutral'] as const;
  return <div className="cm-subagent">
    <div className="cm-subagent-head">
      <strong className="cm-subagent-title" title={thread.title}>{thread.title}</strong>
      <Badge tone={status[1]} dot>{status[0]}</Badge>
      <Badge tone="neutral">{HARNESS_NAMES[thread.harness]}</Badge>
      {thread.model && <span className="cm-muted">{thread.model}</span>}
      {thread.worktreeBranch && <span className="cm-pill" title={thread.worktreePath ?? undefined}>{thread.worktreePath ? <WorktreeIcon /> : <BranchIcon />}<span className="cm-pill-text">{thread.worktreeBranch}</span></span>}
    </div>
    <div className="cm-subagent-body">
      <Timeline thread={thread} detail={detail} onOpenFile={onOpenFile} onOpenPreview={onOpenPreview} />
      <div className="cm-dock">
        <PendingCards requests={detail.pendingRequests} />
        <Composer key={thread.id} thread={thread} draft={null} queue={detail.queue} />
      </div>
    </div>
  </div>;
}
