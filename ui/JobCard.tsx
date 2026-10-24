// Code Mode's own job renderer; every other Shard keeps the renderer below this replacement.
import { useEffect, useState } from 'react';
import { Badge, Button, Icon, Notice, useInner, type BadgeTone, type ShardJob } from '@geode/ui';
import { HARNESS_LABELS, type HarnessId } from './types';
import type { DelegationJobData } from '../server/handoff';

type JobCardProps = { job: ShardJob; chatId: string; onStop?: () => Promise<void> };
type ResultData = Partial<Omit<DelegationJobData, 'filesTouched'>> & {
  filesTouched?: (Omit<DelegationJobData['filesTouched'][number], 'confidence'> & { confidence?: 'reported' | 'observed' })[];
};
type ProgressData = { harness?: HarnessId; phase?: string; filesTouched?: number; files?: number; elapsedMs?: number };
const STATUS: Record<ShardJob['status'] | DelegationJobData['status'], { label: string; tone: BadgeTone }> = {
  running: { label: 'Running', tone: 'accent' }, completed: { label: 'Completed', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' }, cancelled: { label: 'Stopped', tone: 'neutral' },
  interrupted: { label: 'Interrupted', tone: 'warning' }, refused: { label: 'Refused', tone: 'warning' },
  stopped: { label: 'Stopped by billing guard', tone: 'warning' },
};
const elapsed = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
};
const firstLine = (text?: string) => text?.split('\n').map(line => line.trim()).find(Boolean) ?? '';
const number = (value: number) => value.toLocaleString();

function DelegationCard({ job, onStop }: JobCardProps) {
  const running = job.status === 'running';
  const result = job.result?.data as ResultData | undefined;
  const progress = job.progress?.data as ProgressData | undefined;
  const start = job.data as { harness?: HarnessId } | undefined;
  const harness = result?.harness ?? progress?.harness ?? start?.harness;
  const harnessName = harness ? HARNESS_LABELS[harness] : 'Code Mode';
  const status = STATUS[!running && result?.status ? result.status : job.status] ?? STATUS[job.status];
  const [now, setNow] = useState(Date.now);
  const [stopping, setStopping] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [running]);
  const duration = !running && result?.durationMs !== undefined ? result.durationMs
    : running && progress?.elapsedMs !== undefined ? progress.elapsedMs + Math.max(0, now - job.progress!.at)
    : (job.settledAt ?? (running ? now : job.updatedAt)) - job.createdAt;
  const files = result?.filesTouched ?? [];
  const fileCount = running ? progress?.filesTouched ?? progress?.files : result ? files.length + (result.filesMore ?? 0) : undefined;
  const activity = running ? firstLine(job.progress?.text) || (progress?.phase === 'starting' ? 'Starting harness…' : 'Working…') : firstLine(job.result?.text) || firstLine(job.reason);
  const stop = async () => {
    if (!onStop || stopping) return;
    setStopping(true); setError('');
    try { await onStop(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not stop this delegation. Try again.'); }
    finally { setStopping(false); }
  };
  const usage = result?.usage;
  return <li className="code-mode-job" data-part="chat.job-card" data-state={job.status} data-job-id={job.id} data-shard-id={job.shardId}>
    <details className="code-mode-job-details">
      <summary aria-label={`${job.title}. ${status.label}${activity ? `. ${activity}` : ''}`}>
        <span className="code-mode-job-main">
          <strong title={job.title}>{job.title}</strong>
          <span className="code-mode-job-line"><Badge tone={status.tone} dot title={status.label}>{status.label}</Badge><span className="code-mode-job-activity" title={activity}>{activity}</span></span>
        </span>
        <span className="code-mode-job-meta"><span title={harnessName}>{harnessName}</span><span>{elapsed(duration)}</span></span>
        <Icon name="chevron" />
      </summary>
      <div className="code-mode-job-body">
        <p className="code-mode-muted">{harnessName} acts under its own permission rules.</p>
        {job.detail && <p>{job.detail}</p>}
        {running && job.progress?.text && <p>{job.progress.text}</p>}
        {result && <dl className="code-mode-job-facts">
          {result.model && <><dt>Model</dt><dd>{result.model}{result.effort ? ` · ${result.effort} effort` : ''}</dd></>}
          {!result.model && result.effort && <><dt>Effort</dt><dd>{result.effort}</dd></>}
          {result.folder && <><dt>Folder</dt><dd>{result.folder}</dd></>}
          {result.worktree && <><dt>Worktree</dt><dd>{result.worktree.branch ?? 'Detached HEAD'} · {result.worktree.path}</dd></>}
          {result.sessionId && <><dt>Session</dt><dd>{result.sessionId}</dd></>}
        </dl>}
        {usage && <section aria-label="Harness usage" className="code-mode-job-usage">
          <strong>Harness usage</strong>
          <span>{number(usage.input)} input · {number(usage.output)} output{usage.cached !== undefined ? ` · ${number(usage.cached)} cached` : ''} tokens</span>
          {usage.costUsd !== undefined && <span>API-equivalent estimate: ${usage.costUsd.toFixed(4)} · not a plan charge</span>}
        </section>}
        {fileCount !== undefined && <section aria-label="Harness files" className="code-mode-job-files">
          <strong>{fileCount} {fileCount === 1 ? 'file' : 'files'}{running ? ' reported so far' : ''}</strong>
          {files.length > 0 && <ul>{files.map(file => {
            const observed = file.confidence ? file.confidence === 'observed' : file.source === 'git';
            return <li key={file.path}><span className="code-mode-job-path">{file.path}</span><span className="code-mode-muted">{observed ? 'Observed during run' : 'Reported by harness'}</span></li>;
          })}</ul>}
          {!!result?.filesMore && <span className="code-mode-muted">{result.filesMore} more files; list shortened.</span>}
        </section>}
        {job.result?.text && <pre className="code-mode-job-result" data-error={job.status === 'failed' || undefined} tabIndex={0} aria-label={job.status === 'failed' ? 'Delegation error' : 'Delegation result'}>{job.result.text}{job.result.truncated ? '\n… result shortened' : ''}</pre>}
        {job.reason && <p>{job.reason}</p>}
      </div>
    </details>
    <span className="code-mode-job-actions">{running && onStop && <Button variant="ghost" icon={<Icon name="stop" />} busy={stopping} aria-label={`Stop job ${job.title}`} onClick={() => void stop()}>Stop</Button>}</span>
    {error && <Notice className="code-mode-job-error" tone="error">{error}</Notice>}
  </li>;
}

export default function CodeJobCard(props: JobCardProps) {
  const Inner = useInner<JobCardProps>();
  return props.job.shardId === 'code' ? <DelegationCard {...props} /> : <Inner {...props} />;
}
