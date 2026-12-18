import { useEffect, useState, type MouseEvent } from 'react';
import { Badge, Button, Icon, Markdown, Notice, Spinner, type BadgeTone } from '@geode/ui';
import type { GeodeDelegationRecord, TimelineEventRecord } from '../shared/types';
import { formatDuration } from './format';
import { ChevronIcon, PaperclipIcon } from './icons';
import { call, jsonBody, reportError } from './store';

export interface GeodeDelegateCardProps {
  parentThreadId: string;
  event: TimelineEventRecord;
  delegation?: GeodeDelegationRecord;
}

/** Claude Code-style expandable inline card for a `delegate_to_geode` Chat Mode run. */
export default function GeodeDelegateCard({ parentThreadId, event, delegation }: GeodeDelegateCardProps) {
  const payload = event.payload as {
    delegationId?: string;
    title?: string;
    model?: string;
    status?: GeodeDelegationRecord['status'];
    continued?: boolean;
  };
  const taskId = delegation?.id ?? payload.delegationId;
  const title = delegation?.title ?? payload.title ?? 'Geode task';
  const model = delegation?.model ?? payload.model;
  const status = delegation?.status ?? payload.status ?? 'working';
  const steps = delegation?.steps ?? [];
  const files = delegation?.files ?? [];
  const active = status === 'working' || status === 'needs_approval';

  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);

  const started = delegation?.createdAt ?? event.createdAt;
  const elapsed = formatDuration(Math.max(0, (delegation?.finishedAt ?? (active ? now : started)) - started), '0s');
  const [label, tone]: [string, BadgeTone] =
    status === 'needs_approval' ? ['Needs you', 'warning']
      : status === 'working' ? ['Working', 'accent']
        : status === 'result_available' ? ['Done', 'success']
          : status === 'failed' ? ['Failed', 'danger']
            : ['Cancelled', 'neutral'];

  const latestStep = steps.length > 0 ? steps[steps.length - 1] : undefined;
  const stepCountLabel = steps.length > 0 ? `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}` : null;
  const collapsedSubtitle = active
    ? (latestStep?.summary ?? delegation?.phase ?? 'Running in Geode Chat Mode…')
    : (delegation?.summary ? delegation.summary.replace(/\s+/g, ' ').trim() : delegation?.error ?? null);

  const stop = async (click: MouseEvent) => {
    click.stopPropagation();
    if (!taskId) return;
    setStopping(true);
    try {
      await call(`/threads/${encodeURIComponent(parentThreadId)}/geode-delegations/${encodeURIComponent(taskId)}/cancel`, jsonBody({}));
    } catch (error) {
      reportError(error);
    } finally {
      setStopping(false);
    }
  };

  const imageFiles = files.filter(f => f.image && f.previewUrl);
  const otherFiles = files.filter(f => !(f.image && f.previewUrl));

  return (
    <div className="cm-geode-card" data-status={status === 'needs_approval' ? 'needs-you' : status} data-open={open || undefined}>
      <div
        className="cm-geode-head"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={ev => { if (!(ev.target as HTMLElement).closest('button')) setOpen(o => !o); }}
        onKeyDown={ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); setOpen(o => !o); } }}
      >
        <Badge tone={tone} dot>{label}</Badge>
        <Badge tone="neutral">Geode</Badge>
        <span className="cm-delegation-title" title={title}>{title}</span>
        {payload.continued && <Badge tone="neutral">Continued</Badge>}
        {model && <span className="cm-muted cm-delegation-model">{model}</span>}
        {stepCountLabel && <span className="cm-muted cm-geode-count">{stepCountLabel}</span>}
        <span className="cm-muted cm-delegation-time">{elapsed}</span>
        <span className="cm-delegation-actions">
          {active && taskId && (
            <Button variant="ghost" icon={<Icon name="stop" />} busy={stopping} onClick={stop} aria-label={`Stop ${title}`}>
              Stop
            </Button>
          )}
          <ChevronIcon open={open} />
        </span>
      </div>

      {!open && collapsedSubtitle && (
        <div className="cm-geode-preview">
          {active && <Spinner size="small" label="Running" />}
          <span className="cm-geode-preview-text">{collapsedSubtitle}</span>
        </div>
      )}

      {open && (
        <div className="cm-geode-body">
          {steps.length > 0 && (
            <ul className="cm-geode-steps" aria-label="Geode steps">
              {steps.map(step => (
                <li key={step.id} className="cm-geode-step" data-status={step.status}>
                  <span className="cm-geode-step-icon">
                    {step.status === 'running' ? <Spinner size="small" label="Running" />
                      : step.status === 'failed' ? <Icon name="close" />
                        : <Icon name="check" />}
                  </span>
                  <span className="cm-geode-step-text">{step.summary}</span>
                </li>
              ))}
            </ul>
          )}

          {delegation?.error && status === 'failed' && (
            <Notice tone="error">{delegation.error}</Notice>
          )}

          {delegation?.summary && (
            <div className="cm-geode-summary cm-prose">
              <Markdown>{delegation.summary}</Markdown>
            </div>
          )}

          {imageFiles.length > 0 && (
            <div className="cm-geode-images">
              {imageFiles.map(file => (
                <figure key={file.id} className="cm-geode-thumb">
                  <img src={file.previewUrl} alt={file.name} loading="lazy" />
                  <figcaption title={file.name}>{file.name}</figcaption>
                </figure>
              ))}
            </div>
          )}

          {otherFiles.length > 0 && (
            <ul className="cm-chips">
              {otherFiles.map(file => (
                <li key={file.id} className="cm-chip">
                  <PaperclipIcon />
                  <span>{file.name}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
